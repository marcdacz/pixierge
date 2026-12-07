# Pixierge contributor and agent rules

## Scope and collaboration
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
- A real demo video demonstrates the task's observable outcomes. Frontend demos show actual interactions; backend demos show actual API/command/database behavior. Use synthetic fixtures and include relevant failure/recovery scenarios. A code-diff-only video is insufficient.
- Inspect video playback, readability and outcomes; record the video location, scenario coverage, reproduction instructions and implementation revision in the private task note. A render exit code or filename alone is insufficient. Videos complement tests.
- Keep missing video, tooling, evidence or review visibly incomplete. Update task status and its mini-feature diagram accurately. Public handoff includes only safe evidence of delivered behavior.

## UI defaults
- Preserve the established design system. Use reusable tokens for color, spacing, typography, radii and states; use a 4-point spacing system and one primary sans-serif family unless an established system requires otherwise.
- Prefer 12/16px compact gaps and 24/32px section gaps. Keep dense-app titles at or below 24px. Use deliberate grouping and hierarchy instead of decoration.
- Use one primary brand color and purposeful neutrals. Semantic colors carry meaning alongside text/icons. Dark elevation uses surface shades and subtle borders.
- Use semantic HTML/native controls, labels, visible focus, keyboard access, adequate contrast and usable hit targets. Review hierarchy, responsiveness and state coverage before handoff.
- Specify default, hover, pressed, disabled and loading button states. Provide immediate interaction feedback and visible recovery from failed updates. Prefer popovers for contextual controls, modals for blocking decisions and toasts for asynchronous feedback.

## Project checks
- Run `npm run check:rust` and `npm run format:rust:check` for the current Rust workspace foundation.
- Use npm workspaces for JavaScript packages and Cargo workspaces for Rust crates. Commit both lockfiles.
- Frontend and Storybook use npm workspaces. Run `npm test`, `npm run typecheck`, `npm run format:check`, `npm run build` and `npm run build-storybook`; use `npm run test:browser` for real browser interaction/accessibility checks. Native desktop packaging is not configured; do not report native platform checks as passed.
- These instructions define the workflow but do not claim that CI or automated completion gates already enforce it.
