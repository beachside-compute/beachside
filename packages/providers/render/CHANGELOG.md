# @beachside/render

## 0.29.0

### Minor Changes

- [#504](https://github.com/beachside-compute/beachside/pull/504) [`c4d357c`](https://github.com/beachside-compute/beachside/commit/c4d357c107e3d2846c016752df18fa7f2c5d7637) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add Render's `16c-32g`, `32c-64g` and `32c-128g` plans to `resources`, and stop reporting a stale deadline after a suspend. Render restarts the runtime timeout on resume without reporting the new deadline, so `inspect().expires` is now `unknown` once a sandbox has been suspended.

## 0.28.0

### Minor Changes

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Freestyle, Archil, Render and Daytona take a per-create `lifecycle.idleSeconds` and declare idle sleep in `capabilities().idle`. Freestyle and Archil wake on a preview request (`wakeOnRequest`), and Freestyle VMs can live without a deadline (`lifetimeSeconds: null`). Render and Daytona reject `wakeOnRequest` because a request does not wake their sleeping sandboxes.

- [#448](https://github.com/beachside-compute/beachside/pull/448) [`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - `create({ lifecycle: { lifetimeSeconds: null } })` creates a Render sandbox with no runtime timeout.

### Patch Changes

- Updated dependencies [[`38c7232`](https://github.com/beachside-compute/beachside/commit/38c723260b9fcbf3949443b27a8f448b8c85d279), [`e10be21`](https://github.com/beachside-compute/beachside/commit/e10be21fbaaa4d37c554102fa27d43a9352d6f45)]:
  - @beachside/adapter@0.29.0

## 0.27.2

### Patch Changes

- Updated dependencies [[`e75be4f`](https://github.com/beachside-compute/beachside/commit/e75be4fcfed4534f3422fb66c2982302642a06c7)]:
  - @beachside/adapter@0.28.1

## 0.27.1

### Patch Changes

- Updated dependencies [[`9b26c93`](https://github.com/beachside-compute/beachside/commit/9b26c93b4ce50a612dbb11ffbcf8db67497781ab)]:
  - @beachside/adapter@0.28.0

## 0.27.0

### Minor Changes

- [#329](https://github.com/beachside-compute/beachside/pull/329) [`0cd413d`](https://github.com/beachside-compute/beachside/commit/0cd413d964ab0579807a7895fa7824d0772dfd11) Thanks [@pandemicsyn](https://github.com/pandemicsyn)! - Add the `@beachside/render` adapter for Render Sandboxes (lifecycle, binary exec with finite stdin, durable processes, atomic files and streaming directories, blocked egress and HTTPS host allowlists, public previews, memory-preserving suspend/resume, filesystem/runtime snapshots, and OCI image imports).

### Patch Changes

- Updated dependencies []:
  - @beachside/adapter@0.27.0
