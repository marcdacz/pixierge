# Pixierge contributor and agent rules

## Scope and collaboration
- Start each new implementation task in a dedicated new chat unless the current chat is already fresh and dedicated to that task. Name the chat with the task ID (optionally followed by a short outcome). Carry forward the approved plan, acceptance criteria, dependencies and requested implementer/reviewer models. This is a standing owner instruction; do not ask again merely to create or rename the task chat.
- Follow the current task and preserve unrelated work. Inspect repository instructions and existing code before editing.
- Never push to a remote without asking and receiving explicit affirmative approval in the current conversation. Commit, merge and publication permissions are separate.

## Spike tasks
Production implementation follows an explicitly approved spike/design revision. A spike defines the question, scope, deliverables, acceptance criteria, findings, risks and resulting implementation tasks. A spike approval authorises its specified implementation scope, not unrelated work.

### Backend
The output planning document must contain:
- A description of every affected database table, its purpose and relationships; column names, types, nullability/defaults, keys, constraints and descriptions; indexes and migration/backfill or rebuild implications.
- Each affected API endpoint or command contract, with concrete sample requests, successful responses and representative error responses. Include HTTP method/path and status codes for HTTP, or actual names and result/error shapes for IPC, CLI or other interfaces. Do not add HTTP merely to document a command interface.
- Worked examples using the same synthetic inputs to compare current and proposed behavior, outputs and side effects, including meaningful failure cases. Identify absent current behavior in greenfield work.
- Validation methods, compatibility/recovery concerns and implementation tasks. Explain genuinely unaffected database or API sections.

### Frontend
- The primary output is a runnable Storybook experience, with the planning document linking its source, startup instructions, stories and reviewed revision.
- Inspect existing tokens and components. Reuse components and define reusable additions; compose feature screens from them. Reuse approved component code during production implementation.
- Demonstrate the main journey, responsive behavior, realistic data contracts/mocks and applicable loading, empty, error/recovery, success and disabled states.
- Keep unimplemented prototypes private until their corresponding implementation is ready for public inclusion. Obtain explicit design approval before production integration; return material changes for review.

## Implementation tasks and dependencies
- Every task derives from a spike and identifies its concrete outcome, approved revision, dependencies, stable acceptance-criterion IDs, verification methods and demo scenarios.
- Maintain one Mermaid task breakdown per mini feature in the private task store. A new feature gets a new breakdown. Show IDs, outcomes, textual statuses and dependencies; label non-blocking relationships distinctly.
- Task notes are authoritative. Update notes, the linked task table and the diagram together when status or dependencies change. Split graphs when they become difficult to read; link cross-feature prerequisites by task ID.
- Start only when required approvals and dependencies are satisfied. Preserve acceptance criteria; obtain owner approval for scope changes rather than weakening criteria or tests.

## Definition of Done and pre-PR gate
Every implementation task, backend or frontend, must satisfy all of the following before being marked done or eligible for PR creation:
- Every acceptance criterion has verified, revision-specific evidence.
- Applicable tests, builds, lint and other required checks pass. Record actual commands/results and justify non-applicable checks. Never report unavailable platform checks as passed.
- Implementation preserves the approved design/contracts and has the required review. Document delivered behavior and material limitations.
- For approval of visible behavior, give the owner reviewed screenshots from the actual app using synthetic fixtures. Include the relevant states, revision and verification results. Use command or database evidence for behavior that screenshots cannot show.
- Run the automated macOS desktop smoke suite for relevant changes. Its results and screenshots replace a routine request for the owner to smoke-test the app when they cover the behavior at issue. Identify any acceptance criterion that still requires native or manual verification.
- Use desktop smoke results and screenshots as the default approval evidence for covered app lifecycle behavior. Treat video as out of scope unless the owner initiates a recording request. Skip recording prompts, waiver requests and recording dispositions in routine work.
- Keep missing required tooling, evidence or review visibly incomplete. Update task status and its mini-feature diagram accurately. Public handoff includes only safe evidence of delivered behavior.

## UI defaults
- Preserve the established design system. Use reusable tokens for color, spacing, typography, radii and states; use a 4-point spacing system and one primary sans-serif family unless an established system requires otherwise.
- Prefer 12/16px compact gaps and 24/32px section gaps. Keep dense-app titles at or below 24px. Use deliberate grouping and hierarchy instead of decoration.
- Use one primary brand color and purposeful neutrals. Semantic colors carry meaning alongside text/icons. Dark elevation uses surface shades and subtle borders.
- Use semantic HTML/native controls, labels, visible focus, keyboard access, adequate contrast and usable hit targets. Review hierarchy, responsiveness and state coverage before handoff.
- Specify default, hover, pressed, disabled and loading button states. Provide immediate interaction feedback and visible recovery from failed updates. Prefer popovers for contextual controls, modals for blocking decisions and toasts for asynchronous feedback.

## Test conventions
- Name tests: unit `[MethodName]_[Scenario]_[ExpectedResult]`; integration `[Command]_[Scenario]_[ExpectedOutcome]`; E2E `[Action]_[Target]_[Outcome]`; performance `[TestType]_[ServiceOrJourney]_[TrafficShape]`. TypeScript test titles use PascalCase segments separated by underscores; Rust identifiers use snake_case.
- Keep unit tests beside source in `apps/desktop/src` and `packages/ui/src`; Playwright specs, fixtures and baselines under `apps/desktop/tests/e2e/`; performance under `apps/desktop/tests/performance/`; native desktop tests under `apps/desktop/tests/native/`; Rust unit tests inline in `#[cfg(test)]` modules and integration tests under `crates/pixierge-core/tests/`.
- Do not put private ticket IDs, acceptance-criterion numbers or planning decision IDs in code comments; describe behavior directly.

## Project checks
- Run `npm run check:rust` and `npm run format:rust:check` for the current Rust workspace foundation.
- Use npm workspaces for JavaScript packages and Cargo workspaces for Rust crates. Commit both lockfiles.
- Frontend and Storybook use npm workspaces. Run `npm test`, `npm run typecheck`, `npm run format:check`, `npm run build` and `npm run build-storybook`; use `npm run test:browser` for real browser interaction/accessibility checks. Report native platform and packaging checks only for platforms and artifacts actually exercised.
- The full validation gate runs native desktop smoke and screenshot comparisons on macOS. Use `npm run validate -- desktop` for a focused run. Add or extend a scenario when it covers a distinct risk across the UI, Tauri IPC, filesystem, persistence or app lifecycle. Reuse a representative synthetic fixture and keep equivalent permutations in frontend or unit tests. Review intentional visual changes before refreshing baselines.
- These instructions define the workflow but do not claim that CI or automated completion gates already enforce it.

## Efficient execution
- Use `npm run preflight -- tooling|browser|desktop` for environment checks. `npm run desktop:dev` and `npm run desktop:build -- --bundles app` select the scoped Xcode environment automatically; do not change global toolchain settings.
- Use `npm run validate -- <check>` for focused checks and `npm run validate -- --full` for the complete automated gate. Browser focus accepts Playwright arguments after `browser`; build app and Storybook first when their inputs changed. Reports/logs live in ignored `.local/validation/`. Use the report as evidence for the scenarios and checks it ran. Record any other applicable native lifecycle evidence and independent review separately.
- Ordinary browser tests exclude recording specs. When the owner requests a recording, use `npm run demo:browser -- --recording-approved` and inspect playback before sharing it.
- Keep implementer ownership and request independent review after checks are ready. Use focused follow-up review for fixes. Carry compact handoffs with canonical links, approvals, branch, revision, model assignments, evidence and remaining work.
- Reuse evidence only while relevant inputs/environment remain unchanged; keep focused and full results distinct. Check native window minimums against responsive breakpoints and verify native claims natively.
- Task notes remain authoritative. Update their table/diagram together at meaningful status/dependency checkpoints; synchronisation is manual until tooling exists.

## Model-routing trial
- For new tasks, use Sol low/Light for initial planning and independent review; Sol medium for detailed contracts, migrations and filesystem safety; Luna medium for bounded implementation; Terra medium for visual/native interaction; Luna low for routine summaries/captions/docs. Existing task-specific owner assignments take precedence. Established test/capture commands execute locally.
- State and verify model/effort at task start. Set them explicitly when creating an authorised task chat. These instructions cannot switch an existing chat's model; request the matching picker setting or authorised handoff if mismatched. Record owner overrides and escalation reasons; do not silently increase effort or enable fallback.
- The project Codex config supplies only the initial Sol low default. DevLoop's `profiles/pixierge.toml` pins roles for its own commands. Neither mechanism controls arbitrary already-open desktop chats. Compare results and actual usage before broadening the trial.
- Retrospective analysis/recommendations use Sol low/Light (`retro` role). After approval, reclassify fixes and verify the appropriate implementation/visual/contracts model before applying them; approval does not switch the chat model.
- Reviewer effort defaults to Sol low/Light. Increase it only when the owner explicitly instructs elevation; complexity or a suggested escalation alone does not authorise an increase.
