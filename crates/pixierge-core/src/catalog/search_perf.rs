//! PX-03-T01 performance gate.
//!
//! Measures the shipped search statements (`repo::SCOPE_SQL`, `SEARCH_COUNT_SQL`,
//! `SEARCH_ANCHOR_SQL`, `SEARCH_PAGE_SQL`, `SEARCH_TRAILS_SQL`) through the
//! production read path on a warm synthetic catalog of 50,000 items, depth 8,
//! with many distinct and duplicate-named folders.
//!
//! Run it explicitly, in release, because it is a measurement rather than a
//! unit test:
//!
//! ```text
//! DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
//!   cargo test -p pixierge-core --release --locked -- --ignored --nocapture search_budget
//! ```
//!
//! `PIXIERGE_PERF_ITERATIONS` overrides the sample count (default 100).
//! Budgets: first page p95 ≤ 200 ms, next page p95 ≤ 100 ms. A miss is a stop
//! condition for the task: no index or semantic change is made here.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::types::Value;
use rusqlite::{params, Connection};

use super::fold;
use super::{new_id, repo, store::CatalogStore};

const FIRST_PAGE_BUDGET_MS: f64 = 200.0;
const NEXT_PAGE_BUDGET_MS: f64 = 100.0;
const DEPTH: i64 = 8;
const FANOUT: i64 = 2;
const PAGE_LIMIT: u32 = 100;

static COUNTER: AtomicU64 = AtomicU64::new(0);

fn scratch(label: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().canonicalize().unwrap().join(format!(
        "pixierge-perf-{}-{nanos}-{label}",
        std::process::id()
    ));
    std::fs::create_dir_all(&path).unwrap();
    path
}

/// A folder row of the synthetic tree.
struct Node {
    uuid: String,
    relative_path: String,
    depth: i64,
}

fn build_catalog(store: &mut CatalogStore, item_target: usize) -> (String, String, Vec<Node>) {
    let connection = store.connection_mut().expect("store connection");
    let transaction = connection.transaction().expect("fixture transaction");
    let source_uuid = new_id();
    transaction
        .execute(
            "INSERT INTO sources \
             (uuid, display_name, root_path, path_fold, volume_id, dir_ino, availability, \
              scan_state, revision, registered_at, last_probe_at) \
             VALUES (?1, 'Perf', '/perf', '/perf', 1, 1, 'available', 'completed', 1, \
                     '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')",
            [&source_uuid],
        )
        .expect("insert source");
    let source_id: i64 = transaction
        .query_row(
            "SELECT id FROM sources WHERE uuid = ?1",
            [&source_uuid],
            |row| row.get(0),
        )
        .expect("source id");

    let root_uuid = new_id();
    transaction
        .execute(
            "INSERT INTO folders \
             (uuid, source_id, parent_id, name, name_fold, relative_path, depth, created_at) \
             VALUES (?1, ?2, NULL, 'Perf', 'perf', '', 0, '2026-12-13T00:00:00Z')",
            params![root_uuid, source_id],
        )
        .expect("insert root");
    let root_id: i64 = transaction
        .query_row(
            "SELECT id FROM folders WHERE uuid = ?1",
            [&root_uuid],
            |row| row.get(0),
        )
        .expect("root id");

    // A binary tree eight levels deep: 2 + 4 + … + 256 = 510 folders.
    let mut nodes = vec![Node {
        uuid: root_uuid.clone(),
        relative_path: String::new(),
        depth: 0,
    }];
    let mut level: Vec<(i64, String)> = vec![(root_id, String::new())];
    for depth in 1..=DEPTH {
        let mut next = Vec::new();
        for (parent_id, parent_path) in &level {
            for branch in 0..FANOUT {
                let name = format!("Set {} {}", depth, branch);
                let relative_path = if parent_path.is_empty() {
                    name.clone()
                } else {
                    format!("{parent_path}/{name}")
                };
                let uuid = new_id();
                transaction
                    .execute(
                        "INSERT INTO folders \
                         (uuid, source_id, parent_id, name, name_fold, relative_path, depth, \
                          created_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '2026-12-13T00:00:00Z')",
                        params![
                            uuid,
                            source_id,
                            parent_id,
                            name,
                            fold::fold(&name),
                            relative_path,
                            depth
                        ],
                    )
                    .expect("insert folder");
                let id = transaction.last_insert_rowid();
                next.push((id, relative_path.clone()));
                nodes.push(Node {
                    uuid: uuid.clone(),
                    relative_path,
                    depth,
                });
            }
        }
        level = next;
    }

    let folder_ids: Vec<i64> = {
        let mut statement = transaction
            .prepare("SELECT id FROM folders WHERE source_id = ?1 ORDER BY depth, id")
            .expect("folder ids");
        let rows = statement
            .query_map([source_id], |row| row.get::<_, i64>(0))
            .expect("folder rows");
        rows.map(Result::unwrap).collect()
    };

    // Exactly `item_target` rows: one duplicate-named item in the first 100
    // folders, the rest uniquely named and spread round-robin.
    let duplicates = 100.min(item_target);
    let mut inserted = 0usize;
    {
        let mut statement = transaction
            .prepare(
                "INSERT INTO items (uuid, source_id, folder_id, name, name_fold, extension, \
                 byte_size, modified_ns, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 'jpg', 2048, 1797021287000000000, \
                         '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')",
            )
            .expect("item statement");
        for index in 0..duplicates {
            let folder = folder_ids[index % folder_ids.len()];
            statement
                .execute(params![
                    new_id(),
                    source_id,
                    folder,
                    "Shared Photo.jpg",
                    fold::fold("Shared Photo.jpg")
                ])
                .expect("insert duplicate");
            inserted += 1;
        }
        while inserted < item_target {
            let folder = folder_ids[inserted % folder_ids.len()];
            let name = format!("photo_{:05}.jpg", inserted);
            statement
                .execute(params![
                    new_id(),
                    source_id,
                    folder,
                    name,
                    fold::fold(&name)
                ])
                .expect("insert item");
            inserted += 1;
        }
    }
    transaction.commit().expect("commit fixture");
    (source_uuid, root_uuid, nodes)
}

#[derive(Debug, Clone, Copy)]
struct Stats {
    samples: usize,
    min: f64,
    p50: f64,
    p95: f64,
    max: f64,
}

fn stats(mut durations: Vec<f64>) -> Stats {
    durations.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let percentile = |fraction: f64| -> f64 {
        let index = ((durations.len() as f64 * fraction).ceil() as usize).saturating_sub(1);
        durations[index.min(durations.len() - 1)]
    };
    Stats {
        samples: durations.len(),
        min: durations[0],
        p50: percentile(0.50),
        p95: percentile(0.95),
        max: durations[durations.len() - 1],
    }
}

impl std::fmt::Display for Stats {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "n={} min={:.2}ms p50={:.2}ms p95={:.2}ms max={:.2}ms",
            self.samples, self.min, self.p50, self.p95, self.max
        )
    }
}

fn durations<F: FnMut()>(warm: usize, iterations: usize, mut run: F) -> Vec<f64> {
    for _ in 0..warm {
        run();
    }
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let started = Instant::now();
        run();
        samples.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    samples
}

fn explain(conn: &Connection, sql: &str, values: &[Value]) -> Vec<String> {
    let mut statement = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .expect("prepare plan");
    let rows = statement
        .query_map(rusqlite::params_from_iter(values.iter()), |row| {
            row.get::<_, String>(3)
        })
        .expect("run plan");
    rows.map(Result::unwrap).collect()
}

fn text_value(text: Option<&str>) -> Value {
    match text {
        Some(text) => Value::Text(text.to_owned()),
        None => Value::Null,
    }
}

/// Print the plans for one query shape with the bindings production uses: the
/// eligibility list from `repo::eligible_folder_ids` for this exact filter, the
/// exact count, the first page, a continuation page anchored on the last row of
/// the first page, the anchor check, and trails limited to that page's folders.
fn print_plans(
    conn: &Connection,
    source_uuid: &str,
    root_uuid: &str,
    label: &str,
    text: Option<&str>,
    pattern: Option<&str>,
) {
    let source = source_rowid(conn, source_uuid);
    let scope = repo::scope_folders(conn, source, folder_rowid(conn, root_uuid))
        .expect("scope folders for plan bindings");
    let eligible = repo::eligible_folder_ids(&scope, pattern);
    let ids_json = serde_json::to_string(&eligible).expect("eligible folder ids serialise");
    let first = repo::search_items(conn, root_uuid, text, pattern, PAGE_LIMIT, None)
        .expect("plan first page");
    let last = first
        .items
        .last()
        .expect("a required plan shape has a non-empty first page");
    let (anchor_name, anchor_id): (String, i64) = conn
        .query_row(
            "SELECT name_fold, id FROM items WHERE uuid = ?1",
            [&last.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("anchor sort key");
    let trail_ids: Vec<i64> = first
        .folder_trails
        .keys()
        .map(|uuid| folder_rowid(conn, uuid))
        .collect();
    let trail_json = serde_json::to_string(&trail_ids).expect("page folder ids serialise");

    println!(
        "  {label}: first page {} items, {} trail folders; eligible folders {} of {} in scope",
        first.items.len(),
        first.folder_trails.len(),
        eligible.len(),
        scope.len()
    );
    let limit = Value::Integer(i64::from(PAGE_LIMIT) + 1);
    for (sub_label, sql, values) in [
        (
            "count",
            repo::SEARCH_COUNT_SQL,
            vec![
                Value::Integer(source),
                Value::Text(ids_json.to_owned()),
                text_value(text),
            ],
        ),
        (
            "page, first",
            repo::SEARCH_PAGE_SQL,
            vec![
                Value::Integer(source),
                Value::Text(ids_json.to_owned()),
                text_value(text),
                Value::Null,
                Value::Null,
                limit.clone(),
            ],
        ),
        (
            "page, continuation",
            repo::SEARCH_PAGE_SQL,
            vec![
                Value::Integer(source),
                Value::Text(ids_json.to_owned()),
                text_value(text),
                Value::Text(anchor_name),
                Value::Integer(anchor_id),
                limit,
            ],
        ),
        (
            "anchor",
            repo::SEARCH_ANCHOR_SQL,
            vec![
                Value::Text(last.id.clone()),
                Value::Integer(source),
                Value::Text(ids_json.to_owned()),
                text_value(text),
            ],
        ),
        (
            "trails, this page",
            repo::SEARCH_TRAILS_SQL,
            vec![Value::Text(trail_json), Value::Integer(source)],
        ),
    ] {
        println!("    {sub_label}:");
        for line in explain(conn, sql, &values) {
            println!("      {line}");
        }
    }
}

/// Samples the process's resident size while requests are running, so the
/// reported figure is a peak over the measured window rather than a snapshot
/// taken between runs.
struct RssSampler {
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicU64>,
    handle: Option<thread::JoinHandle<()>>,
}

impl RssSampler {
    fn start() -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU64::new(0));
        let stop_thread = stop.clone();
        let peak_thread = peak.clone();
        let handle = thread::spawn(move || {
            while !stop_thread.load(Ordering::Relaxed) {
                peak_thread.fetch_max(rss_kib(), Ordering::Relaxed);
                thread::sleep(Duration::from_millis(25));
            }
        });
        Self {
            stop,
            peak,
            handle: Some(handle),
        }
    }

    fn finish(mut self) -> u64 {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.peak.load(Ordering::Relaxed)
    }
}

fn rss_kib() -> u64 {
    let output = Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .expect("read rss");
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .unwrap_or(0)
}

fn sysctl(name: &str) -> String {
    Command::new("sysctl")
        .args(["-n", name])
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|_| "unknown".to_owned())
}

fn uname(flag: &str) -> String {
    Command::new("uname")
        .arg(flag)
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|_| "unknown".to_owned())
}

fn fixture_dir() -> PathBuf {
    scratch(&format!(
        "budget-{}",
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ))
}

fn open_store(dir: &Path) -> CatalogStore {
    CatalogStore::open(dir.join("catalog.sqlite3"))
}

#[test]
#[ignore = "performance gate: run in release with --ignored --nocapture"]
fn search_budget_at_fifty_thousand_items() {
    let iterations: usize = std::env::var("PIXIERGE_PERF_ITERATIONS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(100);
    let warm = 20usize;
    let item_target = 50_000usize;

    let dir = fixture_dir();
    let rss_start = rss_kib();
    let mut store = open_store(&dir);
    let (source_uuid, root_uuid, nodes) = build_catalog(&mut store, item_target);
    let folders = nodes.len();
    let deepest = nodes.iter().map(|node| node.depth).max().unwrap_or(0);
    let deepest_node = nodes.iter().max_by_key(|node| node.depth).expect("folders");
    let distinct: std::collections::BTreeSet<&str> =
        nodes.iter().map(|node| node.uuid.as_str()).collect();
    assert_eq!(distinct.len(), folders, "every folder has its own id");
    let rss_built = rss_kib();
    let connection = store.connection().expect("connection");

    let item_count: i64 = connection
        .query_row("SELECT count(*) FROM items", [], |row| row.get(0))
        .unwrap();

    println!("\nPX-03-T01 search performance gate");
    println!(
        "machine:      {} / macOS {} / {}",
        sysctl("machdep.cpu.brand_string"),
        sysctl("kern.osproductversion"),
        uname("-m")
    );
    println!("rust:         {} (profile: {})", rustc_version(), profile());
    println!("library:      sqlite {}", sqlite_version(connection));
    println!(
        "fixture:      {} items, {} folders, depth {} (deepest {:?}), 100 duplicate names, warm catalog",
        item_count, folders, deepest, deepest_node.relative_path
    );
    println!(
        "page size:    {} rows; iterations {} after {} warm-up runs",
        PAGE_LIMIT, iterations, warm
    );
    println!(
        "revision:     {}",
        source_revision(connection, &source_uuid)
    );

    // Eligibility is resolved per shape by the shipped helper, so the plan
    // bindings are the ids the command would pass. These assertions prove the
    // required patterns genuinely narrow that list.
    let scope = repo::scope_folders(
        connection,
        source_rowid(connection, &source_uuid),
        folder_rowid(connection, &root_uuid),
    )
    .expect("scope folders for eligibility");
    let all_ids = repo::eligible_folder_ids(&scope, None);
    let star_ids = repo::eligible_folder_ids(&scope, Some("*"));
    let deep_ids = repo::eligible_folder_ids(&scope, Some("*/*"));
    let depth_two_or_more = nodes.iter().filter(|node| node.depth >= 2).count();
    assert_eq!(all_ids.len(), nodes.len(), "the whole source is in scope");
    assert_eq!(
        star_ids.len(),
        nodes.len() - 1,
        "the source root itself never matches a pattern"
    );
    assert_eq!(
        deep_ids.len(),
        depth_two_or_more,
        "a depth-two pattern covers exactly the depth-two subtrees"
    );
    assert!(
        star_ids.len() < all_ids.len(),
        "folder-only bindings are narrower than the whole scope"
    );
    assert!(
        deep_ids.len() < star_ids.len(),
        "combined bindings are narrower than the folder-only list"
    );
    println!(
        "eligibility:  {} ids for no pattern, {} for \"*\", {} for \"*/*\" (of {} scope folders)",
        all_ids.len(),
        star_ids.len(),
        deep_ids.len(),
        scope.len()
    );

    // Query plans for the shipped statements, with representative bindings for
    // each required query shape: the exact count, the first page, a continuation
    // page, the anchor check, and trails for the folders actually on a page.
    println!("\nquery plans (shipped statements, representative bindings)");
    println!("  scope (subtree of the selected folder):");
    for line in explain(
        connection,
        repo::SCOPE_SQL,
        &[
            Value::Integer(folder_rowid(connection, &root_uuid)),
            Value::Integer(source_rowid(connection, &source_uuid)),
        ],
    ) {
        println!("    {line}");
    }
    for (label, text, pattern) in [
        ("filename-only (\"photo_\")", Some("photo_"), None),
        ("folder-only (\"*\")", None, Some("*")),
        (
            "combined (\"photo_19\" + \"*/*\")",
            Some("photo_19"),
            Some("*/*"),
        ),
    ] {
        print_plans(connection, &source_uuid, &root_uuid, label, text, pattern);
    }

    // Shapes required by the gate, plus broad cases that stress the scan.
    let shapes: [(&str, Option<&str>, Option<&str>); 5] = [
        ("filename-only broad (\"photo_\")", Some("photo_"), None),
        (
            "filename-only selective (\"photo_19\")",
            Some("photo_19"),
            None,
        ),
        ("folder-only broad (\"*\")", None, Some("*")),
        ("folder-only deep (\"*/*/*/*\")", None, Some("*/*/*/*")),
        (
            "combined (\"photo_19\" + \"*/*\")",
            Some("photo_19"),
            Some("*/*"),
        ),
    ];

    // Peak resident memory is sampled for the whole measured window, including
    // the widest page, rather than inferred from snapshots before it.
    let sampler = RssSampler::start();
    let mut failures = Vec::new();
    let mut measurements = Vec::new();
    println!("\nmeasurements");
    for (label, text, pattern) in shapes {
        let first = repo::search_items(connection, &root_uuid, text, pattern, PAGE_LIMIT, None)
            .expect("first page");
        let total = first.total_matches.unwrap_or(-1);
        let first_stats = stats(durations(warm, iterations, || {
            let page = repo::search_items(connection, &root_uuid, text, pattern, PAGE_LIMIT, None)
                .expect("first page");
            std::hint::black_box(page.items.len());
        }));
        println!(
            "  {label}: total={total}, trails={}, items={} | first page {first_stats}",
            first.folder_trails.len(),
            first.items.len()
        );
        measurements.push(serde_json::json!({
            "query": label, "page": "first", "p50Ms": first_stats.p50, "p95Ms": first_stats.p95,
            "budgetMs": FIRST_PAGE_BUDGET_MS,
        }));
        if first_stats.p95 > FIRST_PAGE_BUDGET_MS {
            failures.push(format!(
                "{label}: first-page p95 {:.2}ms > {:.0}ms",
                first_stats.p95, FIRST_PAGE_BUDGET_MS
            ));
        }

        let cursor = first
            .next_cursor
            .clone()
            .unwrap_or_else(|| panic!("{label}: expected more than one page"));
        let next_stats = stats(durations(warm, iterations, || {
            let page = repo::search_items(
                connection,
                &root_uuid,
                text,
                pattern,
                PAGE_LIMIT,
                Some(&cursor),
            )
            .expect("next page");
            std::hint::black_box(page.items.len());
        }));
        println!("      next page {next_stats}");
        measurements.push(serde_json::json!({
            "query": label, "page": "next", "p50Ms": next_stats.p50, "p95Ms": next_stats.p95,
            "budgetMs": NEXT_PAGE_BUDGET_MS,
        }));
        if next_stats.p95 > NEXT_PAGE_BUDGET_MS {
            failures.push(format!(
                "{label}: next-page p95 {:.2}ms > {:.0}ms",
                next_stats.p95, NEXT_PAGE_BUDGET_MS
            ));
        }
    }

    // A highly selective query on the same warm catalog: the cost floor when the
    // index supplies a small candidate set.
    {
        let total = repo::search_items(
            connection,
            &root_uuid,
            Some("photo_19999"),
            None,
            PAGE_LIMIT,
            None,
        )
        .expect("selective first page")
        .total_matches
        .unwrap_or(-1);
        let selective = stats(durations(warm, iterations, || {
            let page = repo::search_items(
                connection,
                &root_uuid,
                Some("photo_19999"),
                None,
                PAGE_LIMIT,
                None,
            )
            .expect("selective first page");
            std::hint::black_box(page.items.len());
        }));
        println!(
            "  filename-only highly selective (\"photo_19999\"): total={total} | first page {selective}"
        );
        measurements.push(serde_json::json!({
            "query": "filename-only highly selective", "page": "first",
            "p50Ms": selective.p50, "p95Ms": selective.p95, "budgetMs": FIRST_PAGE_BUDGET_MS,
        }));
        if selective.p95 > FIRST_PAGE_BUDGET_MS {
            failures.push(format!(
                "filename-only highly selective: first-page p95 {:.2}ms > {:.0}ms",
                selective.p95, FIRST_PAGE_BUDGET_MS
            ));
        }
    }

    // A per-page trail map must stay proportional to the page, not the library.
    let widest = repo::search_items(connection, &root_uuid, None, Some("*"), 500, None)
        .expect("wide first page");
    assert!(widest.items.len() <= 500);
    assert!(widest.folder_trails.len() <= widest.items.len());

    let peak = sampler.finish();
    println!(
        "\nmemory:       rss {} KiB at open, {} KiB after fixture; peak {} KiB sampled every 25 ms across all measured requests, including the 500-row page",
        rss_start, rss_built, peak
    );
    println!(
        "budgets:      first page p95 ≤ {:.0}ms, next page p95 ≤ {:.0}ms",
        FIRST_PAGE_BUDGET_MS, NEXT_PAGE_BUDGET_MS
    );
    println!(
        "bounds:       limit 500 → {} items, {} trails, total {}",
        widest.items.len(),
        widest.folder_trails.len(),
        widest.total_matches.unwrap_or(-1)
    );

    drop(store);
    let _ = std::fs::remove_dir_all(&dir);

    if let Some(path) = std::env::var_os("PX_PERFORMANCE_REPORT") {
        let report = serde_json::json!({
            "check": "search-performance", "items": 50_000, "pageSize": PAGE_LIMIT,
            "iterations": iterations, "warmup": warm, "rssPeakKiB": peak,
            "measurements": measurements, "failures": failures,
        });
        std::fs::write(
            path,
            serde_json::to_vec_pretty(&report).expect("serialize performance report"),
        )
        .expect("write performance report");
    }

    if !failures.is_empty() {
        panic!(
            "PX-03-T01 performance gate failed; stop and report without changing indexes or semantics:\n  {}",
            failures.join("\n  ")
        );
    }
}

fn source_rowid(conn: &Connection, source_uuid: &str) -> i64 {
    conn.query_row(
        "SELECT id FROM sources WHERE uuid = ?1",
        [source_uuid],
        |row| row.get(0),
    )
    .expect("source row id")
}

fn folder_rowid(conn: &Connection, folder_uuid: &str) -> i64 {
    conn.query_row(
        "SELECT id FROM folders WHERE uuid = ?1",
        [folder_uuid],
        |row| row.get(0),
    )
    .expect("folder row id")
}

fn source_revision(conn: &Connection, source_uuid: &str) -> i64 {
    conn.query_row(
        "SELECT revision FROM sources WHERE uuid = ?1",
        [source_uuid],
        |row| row.get(0),
    )
    .expect("revision")
}

fn sqlite_version(conn: &Connection) -> String {
    conn.query_row("SELECT sqlite_version()", [], |row| row.get(0))
        .expect("sqlite version")
}

fn rustc_version() -> String {
    Command::new("rustc")
        .arg("--version")
        .output()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .unwrap_or_else(|_| "unknown".to_owned())
}

fn profile() -> &'static str {
    if cfg!(debug_assertions) {
        "debug (budgets are only meaningful in release)"
    } else {
        "release"
    }
}
