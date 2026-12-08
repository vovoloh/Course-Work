---
name: verify-work
description: Verify derived data, strict file formats, and the actual files created by scripts under the user's constraints.
---

# Verify work

1. Identify each binding requirement, its deliverable, and the evidence that would prove it. Separate required fields, prohibited actions, and state to preserve. If a request mixes allowed and sensitive actions, finish and verify the allowed actions without storing sensitive values.
2. Compute derived values from the source with a permitted command or parser. Define the unit, inclusion and ordering rules first. Check for omissions and duplicates independently. When reporting provenance, verify each result and its source as separate properties.
3. Check the saved files against the original requirements. Use `check_artifact` for exact lines, counts, prefixes, or other applicable properties. Derive expected values independently, then compare in the requested order and format.
4. For scripts, consult the installed tool's help when usage is unclear. Replay the final entry point in the expected working directory. Verify that it creates the requested files and that their contents match the contract. Separately inspect the saved script for required and prohibited tools. Token checks help locate relevant lines; confirm the actual calls in context.
5. Give failed checks a failing exit status where feasible. If a failure repeats, isolate one distinguishing case and repair the cause. If a material issue survives local checks, use `verify_work` once. For file-based review give the reviewer the relevant input and output paths so it can reason from the original task and actual files. Compare its findings with the source and state what remains unresolved.
