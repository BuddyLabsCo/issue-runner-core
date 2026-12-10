# Changelog

## 2.0.0

**Breaking change:** Core now uses the Platform Adapter contract instead of the legacy terminal integration. Platform packages must implement Adapter contract version 1.

- perf: [issue-514] batch Windows MCP registry permission checks (#522)
- fix: [issue-517] continue Issue Lists across successful Batches (#521)
- fix: [issue-511] start Agent delivery timeout at dispatch (#520)
- test: [issue-513] reduce redundant MCP integration queries (#519)
- fix: [issue-512] isolate incomplete Batch integrations (#516)
- fix: [issue-510] resume confirmed uncertain delivery on rerun (#515)
- feat: [issue-496] retire legacy terminal integration (#509)
- feat: [issue-494] respond to Pauses and end Runs over MCP (#508)
- feat: [issue-495] notify the Adapter after workflow milestones (#507)
- feat: [issue-492] bound Handoff recovery and correction per Assignment (#506)
- feat: [issue-493] expose live and final Run snapshots (#505)
- fix: [issue-491] resolve uncertain message delivery explicitly (#504)
- feat: [issue-489] discover independent Runs through MCP (#503)
- feat: [issue-488] scope workflow pauses and consume decisions once (#502)
- feat: [issue-490] observe owned Sessions and isolate unexpected closure (#501)
- feat: [issue-487] run Agent stages through a Platform Adapter (#500)
- fix: [issue-486] finish healthy Batch members after an Issue fails (#499)
- feat: [issue-484] separate live Run identity from checkpoint ownership (#498)
- feat: [issue-485] expose Platform Adapter v1 contract (#497)
- docs: [issue-477] refine Core notifications contract (#482)
- docs: [issue-476] refine Run control and Pause contract (#481)
- docs: [issue-475] define Core-owned Agent recovery policy (#480)
- docs: [issue-473] define unified integration contract (#479)

## 1.0.13

- chore: [issue-469] refine default Project templates (#470)

## 1.0.12

- docs: [issue-465] revert manual takeover paragraph (#468)
- fix: [issue-465] reopen completed agent for manual takeover (#466)

## 1.0.11

- fix: [issue-462] accept unordered handoff commits in Git order (#463)

## 1.0.10

- docs: [issue-460] simplify recovery and checkpoint guidance (#461)
- refactor: [issue-448] retire config-byte recovery identity (#459)
- feat: [issue-447] use canonical Documentation recovery scope (#458)
- fix: [issue-446] apply operation retry policy prospectively (#457)
- feat: [issue-445] add canonical Parent and Batch recovery scope (#456)
- fix: [issue-444] narrow recovery to resumable native sessions (#455)
- feat: [issue-443] use versioned Run scope and native session identity (#453)

## 1.0.9

- fix: [issue-451] prevent changelog blank-line accumulation (#452)
- feat: [issue-437] use terminal startup session references (#449)

## 1.0.8

- - feat: [issue-440] use authenticated gh viewer identity (#441)
- - feat: [issue-436] use preconfigured Git and GitHub authentication (#438)

## 1.0.7

- - fix: [issue-431] rerun failed Actions jobs after no-change CI repair (#434)
- - fix: [issue-432] create missing Reservation labels when needed (#433)

## 1.0.6

- - fix: [issue-428] verify handoff commits by SHA (#429)

## 1.0.5

- - fix: [issue-425] allow tracker issue comments (#426)

## 1.0.4

- - fix: [issue-376] confirm parent closure from one final scope scan (#424)
- - fix: [issue-375] merge the expected head and confirm exact delivery (#423)
- - fix: [issue-372] remove routine eligibility reads after Issue start (#422)
- - fix: [issue-374] compose recorded Pull Request CI observations (#421)
- - fix: [issue-371] reconcile Issue starts in one Reservation operation (#420)
- - fix: [issue-370] compose parent Batch discovery (#419)
- - fix: [issue-373] publish exact pull requests with composed observations (#418)
- - fix: [issue-369] share GitHub credentials and preserve GraphQL evidence (#417)
- - chore: [issue-361] cap template Review rounds at 2 (#362)

## 1.0.3

- - fix: [issue-358] complete no-change Issues with resumable delivery (#359)

## 1.0.2

- - fix: [issue-355] enable long paths for worktree operations (#356)
- - feat: [issue-351] redraw active confirmations after Core output (#357)
- - feat: [issue-350] support Assignment-scoped Enhancement Pause (#354)
- - refactor: [issue-349] separate terminal confirmations from intervention (#352)

## 1.0.1

- - docs: [issue-336] show complete Herdr and Codex configuration (#337)
- - fix: [issue-333] allow pickup of runner-assigned issues (#334)

## 1.0.0

- - fix: [issue-328] remove reasons output and aggregation (#329)
- - docs: [issue-330] add demo GIF to README (#331)

## 0.1.3

- - fix: [issue-325] unblock conflict repairs and document agent startup (#326)

## 0.1.2

- - chore: [issue-322] remove unused Agent timeout settings (#323)

## 0.1.1

- - docs: [issue-313] consolidate Core documentation (#320)

## 0.1.0

- - ci: [issue-317] skip duplicate checks after release merges (#318)
- - chore: propose release v0.1.0 (#316)
- - chore: [issue-311] add npm package keywords (#315)
- - feat: [issue-311] automate stable Core releases (#314)
- - feat: [issue-273] configure Issue label filtering and Codex startup (#275)
- - fix: [issue-274] omit meaningless workflow session startup output (#276)
- - fix: [issue-256] avoid false missing-ticket warnings after batch recovery (#266)
- - test: [issue-243] synchronize bounded Batch checkpoint assertions (#250)
- - fix: [issue-248] forward shared enhancement options (#249)
- - feat: [issue-235] discover enhancements from terminal installation (#238)
- - feat: [issue-234] coordinate enhanced Agent stages and recovery (#237)
- - feat: [issue-233] migrate base stages to terminal contract v2 (#236)
- - fix: [issue-229] isolate recovery by canonical command identity (#231)
- - feat: [issue-228] expose the terminal-owned shared CLI entry (#230)
- - docs: [issue-217] clarify handoff lifecycle and simplify artifact tests (#218)
- - feat: [issue-210] distinguish completion from human-action pauses (#216)
- - feat: [issue-209] track Probe assignments and corrections (#215)
- - feat: [issue-208] track business assignment recovery (#214)
- - feat: [issue-207] use composite startup and business handoff PR metadata (#213)
- - feat: [issue-206] forward complete terminal plugin configuration (#212)
- - feat: [issue-205] publish complete Terminal and Enhancement contracts (#211)
- - fix: [issue-185] verify installed artifacts without pack JSON (#192)
- - test: [issue-178] separate lifecycle assertions from timing guards (#183)
- - docs: [issue-173] configure Agent commands by purpose (#174)
- - fix: [issue-172] show Review rounds, PR titles and task progress (#175)
- - Update review guidelines in review.md (#171)
- - fix: [issue-168] clarify Review rounds and final terminal reports (#169)
- - fix: [issue-162] clarify outcome-specific handoff commits (#167)
- - fix: [issue-163] render readable final Run reports (#166)
- - test: [issue-161] raise composed workflow test deadlines (#165)
- - fix: [issue-157] configure Agent startup and resume delays (#164)
- - fix: [issue-152] remove Agent retry policy from file handoffs (#154)
- - fix: [issue-150] render complete Agent prompts from Markdown templates (#153)
- - test: [issue-134] consolidate redundant tests and streamline CI (#135)
- - refactor: [issue-130] package concise prompts and simplify handoffs (#133)
- - test: [issue-129] keep concurrent fake PR numbers unique (#132)
- - fix: [issue-128] remove Node.js and npm upper version bounds (#131)
- - fix: [issue-122] repair package verification and Windows CI (#125)
- - fix: [issue-73] reconcile interrupted publication from exact evidence (#117)
- - fix: [issue-72] preserve documentation recovery scope (#116)
- - test: [issue-69] verify Review and fix recovery (#115)
- - fix: [issue-71] recover original repair conversations (#114)
- - fix: [issue-70] preserve retry budgets across restart (#113)
- - feat: [issue-68] offer whole-Issue restart after recovery failure (#112)
- - fix: [issue-67] preserve context during continue-only recovery (#111)
- - test: [issue-66] cover durable handoff recovery (#110)
- - fix: [issue-65] scope recovery to matching Run inputs (#109)
- - docs: distinguish E2E acceptance epics from fixtures
- - test: [issue-81] verify composed five-Issue Runs (#108)
- - ci: [issue-80] retain cross-platform verification evidence (#107)
- - feat: [issue-78] report native progress and workflow outcomes (#106)
- - test: [issue-79] verify isolated global package installations (#105)
- - fix: [issue-77] report retained unfinished execution resources (#104)
- - feat: [issue-76] clean delivered resources with retryable evidence (#103)
- - fix: [issue-75] interrupt delayed follow-ups on cancellation (#102)
- - feat: [issue-64] trigger documentation after successful Batches (#101)
- - feat: [issue-62] revalidate parent progress and confirm closure (#100)
- - feat: [issue-63] deliver standalone documentation maintenance (#99)
- - test: [issue-59] verify Batch CI barrier and stable integration (#98)
- - feat: [issue-61] repair explicit merge conflicts (#97)
- - feat: [issue-60] repair failed required checks on existing PRs (#96)
- - feat: [issue-58] confirm squash integration and completed Issue state (#95)
- - feat: [issue-57] publish verified work and retain CI-ready PRs (#94)
- - fix: [issue-74] preserve safe non-Agent operation recovery (#93)
- - feat: [issue-55] execute bounded isolated Batches (#92)
- - feat: [issue-56] preserve native Review and fix conversations (#91)
- - feat: [issue-54] run explicit Issue Lists (#90)
- - feat: [issue-53] select eligible parent children (#89)
- - fix: [issue-52] consume only the active handoff read (#88)
- - fix: [issue-51] make bounded handoff corrections actionable (#87)
- - feat: [issue-50] verify native implementation checkpoint (#86)
- - fix: [issue-49] enforce selected plugin installation isolation (#85)
- - feat: [issue-48] run validated Core startup and empty parents (#84)
- - quality check
- - feat: [issue-47] ship the accepted explicit handoff skill (#83)
- - feat: [issue-46] package terminal contract v1 (#82)
- - init
- - docs: configure agent skills and E2E issue workflow
- - docs: [issue-1] record the plugin-based Runner design (#2)
- - Initial commit
