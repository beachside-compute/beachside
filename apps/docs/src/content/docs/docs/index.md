---
title: Beachside SDK
description: Create sandboxes, run code, and move files with one TypeScript SDK for boxd, Freestyle, Daytona, E2B, Archil, Upstash Box and more.
---

Beachside is a server-side TypeScript SDK for creating sandboxes, running commands, and moving files across providers. **boxd, Freestyle, Daytona, E2B, Archil and Upstash Box are separately installed adapters.** Boat, Runloop, exe.dev, Vercel Sandbox and Modal are experimental; see [tested provider support](/docs/providers/support/). Other providers can integrate through the public adapter API.

Start with [Getting started](/docs/direct-quickstart/) to install the SDK, run your first command and clean up the sandbox.

See complete applications in [Recipes](/docs/recipes/): a [pull request reviewer](/docs/recipes/pr-review/) that runs Pi on Freestyle, [traced Pi runs](/docs/recipes/pi-tracing/), and [OpenCode in a Daytona or E2B sandbox](/docs/recipes/opencode/).

## Build with an agent

Copy a prompt to give your coding agent the right imports, examples, and constraints:

- [Build an application with Beachside](/docs/agents/build-with-sdk/)
- [Build a provider integration for Beachside](/docs/agents/build-a-provider/)

## Use the command line

The [`beachside` CLI](/docs/cli/) creates, uses and cleans up sandboxes from your shell, with JSON output and exit codes designed for coding agents.

## Use the SDK

| Task                                  | Guide                                                        |
| ------------------------------------- | ------------------------------------------------------------ |
| Create a sandbox and run commands     | [Sandboxes and execution](/docs/guides/resources/)           |
| Read and write files, capture output  | [Files and output](/docs/guides/files-and-output/)           |
| Stream process text or use a terminal | [Processes and streaming](/docs/guides/text-streaming/)      |
| Access a sandbox HTTP service         | [HTTP previews](/docs/guides/preview-access/)                |
| Choose an image or build one          | [Images and networking](/docs/guides/images-and-networking/) |
| Save snapshots or reuse volumes       | [Snapshots and volumes](/docs/guides/snapshots-and-volumes/) |
| Handle a timeout or lost response     | [Errors and recovery](/docs/guides/recovery/)                |
| Fix common setup issues               | [Troubleshooting](/docs/guides/troubleshooting/)             |

## Choose a provider

The [Tested provider support](/docs/providers/support/) matrix shows which operations have been exercised against real providers, along with the tested configuration and limits. Choose setup and limits for your adapter:

| Adapter                                     | What you get                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [boxd](/docs/providers/boxd/)               | MicroVMs from OCI images with commands, files, egress allowlists, memory snapshots, fork, pause/resume, disks and previews.                             |
| [Freestyle](/docs/providers/freestyle/)     | Ubuntu microVMs with blocked egress, memory snapshots, pause/resume and public previews.                                                                |
| [Daytona](/docs/providers/daytona/)         | Commands, files, processes, snapshots, volumes and suspend/resume.                                                                                      |
| [E2B](/docs/providers/e2b/)                 | Commands, files, processes, snapshots and suspend/resume.                                                                                               |
| [Archil](/docs/providers/archil/)           | Persistent microVMs on durable disks, with pause/resume, fork snapshots and volumes.                                                                    |
| [Upstash Box](/docs/providers/upstash-box/) | Ephemeral and regular boxes with commands, files, process control, snapshots and previews.                                                              |
| [Render](/docs/providers/render/)           | Render Sandboxes with binary exec, processes, atomic files, blocked egress and allowlists, memory-preserving suspend/resume, snapshots and OCI imports. |
| [Boat](/docs/providers/boat/)               | Experimental. Full Ubuntu VMs with commands, files, archive/resume, snapshots and renewal.                                                              |
| [Runloop](/docs/providers/runloop/)         | Experimental; winding down. Devboxes with blocked egress, snapshots and previews.                                                                       |
| [exe.dev](/docs/providers/exe-dev/)         | Experimental. Persistent Linux VMs with pause/resume, VM copies as forks and HTTPS previews.                                                            |
| [Vercel Sandbox](/docs/providers/vercel/)   | Experimental. Short-lived Node 24 sandboxes with commands and files.                                                                                    |
| [Modal](/docs/direct-quickstart/)           | Experimental. Commands, files and processes in Modal sandboxes.                                                                                         |

For API details, use the [TypeScript reference](/docs/reference/typescript/). To add a provider, start with [Write an adapter](/docs/guides/write-an-adapter/).
