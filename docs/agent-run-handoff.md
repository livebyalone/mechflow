# Hand off a model experiment

Use this project-specific handoff alongside the operator's `game-mechanics-modeling`
workflow, when available. It records evidence and decisions; it does not change
host settings, grant access to models, or authorize any write.

## Roles and checkpoints

1. **Owner** gives the question, model root, permitted relative IDs, limits, and
   private output location. Choose a fixture or offline copy when real input is
   not approved. The experiment stays scoped to that root.
2. **Runner** reads a single approved snapshot, keeps `inputDigest` (raw SHA-256)
   and `baseHash` (conditional-write version) separate, and executes the
   [versioned run](run-experiments.md). Repeat the same seed/options against the
   same bytes and engine revision. Preserve the receipt, including failure or
   budget refusals. With MCP, allowlist the [read-only receipt calls](mcp.md#opt-in-read-only-receipts)
   for this role, or use the CLI; the normal MCP server still has write tools.
3. **Reviewer** checks the input, receipts, units, replay, and scope. Separate
   observation, inference and hypothesis. Do not treat `invalid`, `failed` or
   `bounded` as good outcomes, or a successful run as proof of balance.
4. **Owner decides** whether to accept a result or approve a separate edit. A
   write approval names the exact model, reviewed `baseHash`, diff, single
   writer and recovery copy. Without all of them, the handoff remains read-only.
5. **Writer**, only after that approval, rereads and compares the reviewed hash,
   then [submits the edit once](model-files.md#conditional-writes). If the file
   changed, stop for a new review; never retry with the latest hash attached to
   the old diff. Record the resulting hash and fresh verification. Use the
   [recovery procedure](model-backup.md#restore-without-replacing-a-live-root)
   if a separate repair is needed; do not overwrite a live root during restore.

## Copyable handoff

```markdown
# Experiment <label>
- Status: Proposed | Observed | Accepted | Rejected | Superseded
- Owner / runner / reviewer / optional single writer:
- Approved root or offline copy label, model IDs, output scope and date:
- Question, target metric, units, assumptions and exclusions:
- Input: relative ID; inputDigest (SHA-256); baseHash (SHA-1)
- Execution: engineCommit, formatVersion, semanticsVersion, seed, options, workBudget
- Evidence: receipt/CSV location and checksums, replay equality, resultKind and endReason
- Observation / inference / hypothesis and limits:
- Review: reviewer, disposition and what remains unverified:
- Write decision: NOT APPROVED (default) / approval reference and exact reviewed diff+hash
- Recovery: separately retained source version/inventory and verified target for restore
- If applied: only writer, reviewed base, returned hash and post-write verification
```

Keep asset paths, diffs, recovery receipts, and possibly sensitive diagnostics in
approved project storage, not GitHub comments or general Agent memory. A handoff
with no approved write is complete once the read-only evidence is ready for its
reviewer; it need not modify a model to demonstrate the process.
