# TODO

## Prompt & Command Truncation

- [ ] **Handle `agy` 128 KiB single-prompt truncation & long bash command truncation**
  - `agy` silently truncates individual prompts larger than ~128 KiB (affecting large pastes, long handoff payloads, and long shell command outputs/inputs).
  - Investigate interaction with long bash command truncation on the OpenCode/ACP boundary.
  - Evaluate chunked prompt delivery (sending preceding chunks and cancelling before generation, then letting the final chunk trigger the reply — as used in `magpie-community/plugins` `agy-cli`) on `agy 1.6+`, or adding explicit truncation warnings / chunking guards.
