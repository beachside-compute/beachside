---
title: Generated TypeScript API index
description: Exported API names generated from the built package declarations.
---

> Generated from the package declaration files. Run `bun run --cwd apps/docs typescript:generate` after building packages. The [TypeScript SDK reference](/docs/reference/typescript/) explains behavior and recovery guarantees.

## SDK

Import from `beachside`.

| Export                             | Kind      |
| ---------------------------------- | --------- |
| `ADAPTER_CONTRACT_VERSION`         | re-export |
| `AdapterCapabilities`              | type      |
| `AdapterConnectOptions`            | type      |
| `AdapterDirectClient`              | re-export |
| `AdapterImage`                     | re-export |
| `AdapterOperation`                 | re-export |
| `AdapterRecoveryReference`         | type      |
| `AdapterSandbox`                   | re-export |
| `AdapterSnapshot`                  | re-export |
| `AdapterVolume`                    | re-export |
| `AdvancedIdentity`                 | type      |
| `AdvancedObservation`              | type      |
| `AdvancedOperationKind`            | type      |
| `AdvancedOperationResult`          | type      |
| `ArtifactDeletionResult`           | re-export |
| `assertResourceIdentity`           | re-export |
| `assertResourceScope`              | re-export |
| `Beachside`                        | value     |
| `BeachsideClient`                  | type      |
| `BeachsideError`                   | re-export |
| `Capabilities`                     | type      |
| `CloseOptions`                     | type      |
| `CloudPendingEvent`                | type      |
| `CloudRetryEvent`                  | type      |
| `CloudSyncOptions`                 | type      |
| `ConnectOptions`                   | type      |
| `CreateInput`                      | type      |
| `CreatePlan`                       | type      |
| `createProcessTail`                | re-export |
| `Deadline`                         | type      |
| `diagnosticContext`                | re-export |
| `DiagnosticContext`                | type      |
| `DirectBeachsideClient`            | type      |
| `DirectCapabilities`               | type      |
| `DirectConnectOptions`             | type      |
| `DirectoryResult`                  | type      |
| `DirectSandboxHandle`              | type      |
| `EnvValue`                         | type      |
| `ExecInput`                        | type      |
| `ExecOptions`                      | type      |
| `ExecOutput`                       | type      |
| `ExecStdinStream`                  | type      |
| `Fact`                             | type      |
| `FileEntry`                        | type      |
| `FileReadOptions`                  | type      |
| `FileStat`                         | type      |
| `FileStreamOptions`                | type      |
| `FileStreamWriteOptions`           | type      |
| `FilesystemError`                  | re-export |
| `FileWriteOptions`                 | type      |
| `ForkCapabilities`                 | type      |
| `ForkRequest`                      | re-export |
| `Image`                            | re-export |
| `ImageBuildResult`                 | type      |
| `ImageHandle`                      | type      |
| `ImageInfo`                        | re-export |
| `ImageInput`                       | type      |
| `KnownCloudSandbox`                | type      |
| `MountCapabilities`                | type      |
| `MountSpec`                        | re-export |
| `NetworkPolicy`                    | type      |
| `NoExitCodeError`                  | re-export |
| `NonzeroExitError`                 | re-export |
| `ObservabilityOptions`             | type      |
| `OperationHandle`                  | type      |
| `OperationOutcome`                 | type      |
| `OutcomeUnknownError`              | re-export |
| `OutputPreview`                    | type      |
| `outputText`                       | re-export |
| `PreparedAdapterAttempt`           | re-export |
| `PreparedImage`                    | type      |
| `Preserve`                         | re-export |
| `Preview`                          | type      |
| `ProcessChunk`                     | type      |
| `ProcessExit`                      | type      |
| `ProcessFailure`                   | type      |
| `ProcessHandle`                    | type      |
| `ProcessLine`                      | type      |
| `ProcessLineOptions`               | type      |
| `ProcessOutput`                    | type      |
| `ProcessOutputBytes`               | type      |
| `ProcessOutputFormat`              | type      |
| `ProcessReference`                 | type      |
| `ProcessSignal`                    | type      |
| `ProcessStatus`                    | type      |
| `ProcessTail`                      | type      |
| `ProcessTailOptions`               | type      |
| `ProcessTermination`               | type      |
| `ReadOptions`                      | type      |
| `readProcessLines`                 | re-export |
| `ReadTextLinesOptions`             | type      |
| `RecoveredOperation`               | type      |
| `RecoveryReference`                | type      |
| `RenewRequest`                     | type      |
| `RenewResult`                      | type      |
| `ResourceKind`                     | re-export |
| `ResourceMinimums`                 | type      |
| `ResourceReference`                | re-export |
| `RestoreCapabilities`              | type      |
| `RestoreInput`                     | type      |
| `RestoreRequest`                   | re-export |
| `ResumeResult`                     | type      |
| `RunSetupOptions`                  | type      |
| `SandboxCleanupError`              | re-export |
| `SandboxCloudHint`                 | type      |
| `SandboxCredentialRevocationError` | re-export |
| `SandboxCredentials`               | type      |
| `SandboxGetOptions`                | type      |
| `SandboxGrantStatus`               | type      |
| `SandboxHandle`                    | type      |
| `SandboxInfo`                      | type      |
| `SandboxList`                      | type      |
| `SandboxListEntry`                 | type      |
| `SandboxListInput`                 | type      |
| `SandboxReference`                 | type      |
| `SandboxResources`                 | type      |
| `SandboxScopeCallbackOutcome`      | type      |
| `SandboxScopeOptions`              | type      |
| `SandboxState`                     | type      |
| `secret`                           | re-export |
| `Secret`                           | re-export |
| `SECRET_PRESETS`                   | re-export |
| `SecretPreset`                     | type      |
| `SecretSupport`                    | type      |
| `SecretTarget`                     | type      |
| `Setup`                            | re-export |
| `SetupCreateOptions`               | type      |
| `SetupDefinition`                  | re-export |
| `SetupDefinitionInput`             | type      |
| `SetupEvent`                       | type      |
| `SetupFailedError`                 | re-export |
| `SetupInput`                       | type      |
| `SetupOutput`                      | type      |
| `SetupParallel`                    | type      |
| `SetupPhase`                       | type      |
| `SetupReport`                      | type      |
| `SetupRunOptions`                  | type      |
| `SetupStep`                        | type      |
| `SetupStepOptions`                 | type      |
| `SetupStepRef`                     | type      |
| `SetupStepReport`                  | type      |
| `SnapshotHandle`                   | type      |
| `SnapshotInfo`                     | re-export |
| `SnapshotListInput`                | type      |
| `SnapshotPlan`                     | type      |
| `SnapshotProfile`                  | type      |
| `SnapshotRequest`                  | re-export |
| `SnapshotRequirements`             | re-export |
| `SnapshotResult`                   | type      |
| `SshAuth`                          | type      |
| `SshAuthMethod`                    | type      |
| `SshCapabilities`                  | type      |
| `SshProxy`                         | type      |
| `SshTarget`                        | type      |
| `StartProcessInput`                | type      |
| `StartTerminalInput`               | type      |
| `Support`                          | type      |
| `SuspendResult`                    | type      |
| `TerminalDimensions`               | type      |
| `TerminalHandle`                   | type      |
| `TransferPolicy`                   | type      |
| `UnsupportedFeatureError`          | re-export |
| `validateResourceReference`        | re-export |
| `VolumeCapabilities`               | type      |
| `VolumeCreateInput`                | re-export |
| `VolumeHandle`                     | type      |
| `VolumeInfo`                       | re-export |
| `WaitAbortedError`                 | re-export |
| `WaitOptions`                      | type      |
| `WalkFileEntry`                    | type      |
| `WalkFilesOptions`                 | type      |

## Credential broker client

Import from `@beachside/credential-client`.

| Export                         | Kind      |
| ------------------------------ | --------- |
| `BrokerAlertDestination`       | type      |
| `BrokerAlertDestinationInput`  | type      |
| `BrokerAlertKind`              | type      |
| `BrokerCanary`                 | type      |
| `BrokerCanaryEvent`            | type      |
| `BrokerCanaryToken`            | type      |
| `BrokerDeploymentConfig`       | type      |
| `BrokerEndpoint`               | type      |
| `BrokerEndpointCredential`     | type      |
| `BrokerEndpointHeader`         | type      |
| `BrokerGrant`                  | interface |
| `BrokerGrantRequest`           | interface |
| `BrokerGrantSummary`           | type      |
| `BrokerIntegration`            | type      |
| `BrokerIntegrationCredential`  | type      |
| `BrokerIntegrationInput`       | type      |
| `BrokerIntegrationKind`        | type      |
| `BrokerIntegrationKindName`    | type      |
| `BrokerRequestLimit`           | type      |
| `BrokerRequestOptions`         | type      |
| `BrokerStatus`                 | type      |
| `BrokerTenantConfigInput`      | type      |
| `BrokerWorkflowInput`          | type      |
| `BrokerWorkflowPolicy`         | type      |
| `BrokerWorkflows`              | type      |
| `createCredentialBroker`       | function  |
| `createCredentialBrokerAdmin`  | re-export |
| `CredentialBrokerAdminOptions` | type      |
| `CredentialBrokerAuth`         | type      |
| `CredentialBrokerError`        | re-export |
| `CredentialBrokerOptions`      | interface |
| `githubActionsOidc`            | function  |
| `githubGrantEnv`               | function  |
| `grantEnvPrefix`               | function  |
| `integrationBaseURL`           | function  |
| `integrationBaseURLAliases`    | function  |
| `IssuanceRefusal`              | type      |
| `maxGrantTtlSeconds`           | re-export |
| `SandboxEndpoint`              | interface |
| `SandboxGrant`                 | interface |
| `SandboxIntegrations`          | interface |

## Daytona adapter

Import from `@beachside/daytona`.

| Export                     | Kind      |
| -------------------------- | --------- |
| `boundedBytes`             | function  |
| `createDaytonaAdapter`     | re-export |
| `daytona`                  | re-export |
| `DAYTONA_ALLOWLIST_LIMITS` | value     |
| `daytonaAdapter`           | re-export |
| `DaytonaDriver`            | class     |
| `DaytonaEndpointPair`      | type      |
| `DaytonaInput`             | type      |
| `daytonaNetworkFields`     | function  |
| `DaytonaNetworkFields`     | type      |
| `daytonaNetworkMatches`    | function  |
| `DaytonaNetworkPolicy`     | type      |
| `daytonaProvider`          | function  |
| `daytonaRegistration`      | function  |

## E2B adapter

Import from `@beachside/e2b`.

| Export             | Kind      |
| ------------------ | --------- |
| `createE2BAdapter` | function  |
| `e2b`              | re-export |
| `E2B_ENDPOINT`     | re-export |
| `e2bAdapter`       | value     |
| `E2BTransport`     | type      |
| `MAX_BYTES`        | re-export |

## Experimental Modal adapter

Import from `@beachside/modal`.

| Export               | Kind      |
| -------------------- | --------- |
| `createModalAdapter` | re-export |
| `modal`              | re-export |
| `MODAL_ENDPOINT`     | re-export |
| `modalAdapter`       | re-export |
| `ModalOptions`       | type      |
| `ModalTransport`     | type      |

## Adapter authoring

Import from `@beachside/adapter`.

| Export                         | Kind      |
| ------------------------------ | --------- |
| `AdapterCheckpointError`       | class     |
| `AdapterConnection`            | type      |
| `AdapterDefinition`            | type      |
| `AdapterError`                 | re-export |
| `AdapterErrorCode`             | type      |
| `AdapterFilesystemError`       | re-export |
| `AdapterSession`               | type      |
| `AdapterSetup`                 | type      |
| `AdapterSetupConfigValue`      | type      |
| `AdapterSetupValue`            | type      |
| `AttemptContext`               | type      |
| `bindAdapter`                  | re-export |
| `BoundAdapter`                 | type      |
| `Command`                      | type      |
| `connectAdapter`               | function  |
| `continueOperation`            | re-export |
| `createAttemptContext`         | function  |
| `CreateInput`                  | type      |
| `createObserveContext`         | function  |
| `CreateSandboxInput`           | re-export |
| `CreateValue`                  | type      |
| `defineAdapter`                | function  |
| `DestroyValue`                 | type      |
| `DirectoryResult`              | type      |
| `ExecCommand`                  | re-export |
| `ExecInput`                    | type      |
| `ExecRequest`                  | re-export |
| `ExecValue`                    | type      |
| `FileEntry`                    | type      |
| `FileMutationInput`            | type      |
| `FileMutationIntent`           | re-export |
| `FileMutationValue`            | re-export |
| `FileStat`                     | type      |
| `FileTransferContext`          | type      |
| `FileTransferInput`            | type      |
| `FileWriteInput`               | type      |
| `FileWriteValue`               | type      |
| `Guarantees`                   | type      |
| `HostContext`                  | type      |
| `Image`                        | type      |
| `ImageBuildInput`              | type      |
| `ImageBuildValue`              | type      |
| `ImageInput`                   | type      |
| `isOutcome`                    | function  |
| `Json`                         | type      |
| `MAX_DIRECTORY_ENTRIES`        | re-export |
| `MAX_DIRECTORY_NAME_BYTES`     | re-export |
| `MAX_EXEC_STDIN_BYTES`         | re-export |
| `Mutation`                     | type      |
| `NativeProcess`                | interface |
| `NativeProcessExit`            | type      |
| `NativeProcessStatus`          | type      |
| `ObserveContext`               | type      |
| `observeOperation`             | re-export |
| `OciImage`                     | type      |
| `OperationInput`               | type      |
| `OperationKind`                | type      |
| `OperationOutcome`             | re-export |
| `operationParts`               | function  |
| `OperationParts`               | type      |
| `outcomeKind`                  | function  |
| `Pending`                      | type      |
| `PolicyAdapterDefinition`      | type      |
| `PreparedOperation`            | type      |
| `prepareOperation`             | re-export |
| `ProcessObservationFailure`    | type      |
| `ProcessOutput`                | type      |
| `ProcessOutputBytes`           | type      |
| `ProcessOutputFormat`          | type      |
| `ProcessReopenInput`           | type      |
| `ProcessSignal`                | type      |
| `ProcessStartContext`          | type      |
| `ProcessStartInput`            | type      |
| `ReadContext`                  | type      |
| `RecoveryAttempt`              | type      |
| `RecoveryResource`             | type      |
| `Rejected`                     | type      |
| `RetainedArtifact`             | type      |
| `RuntimeResult`                | type      |
| `RuntimeSession`               | type      |
| `SafeError`                    | re-export |
| `Sandbox`                      | type      |
| `Scope`                        | type      |
| `submitOperation`              | re-export |
| `TerminalDimensions`           | type      |
| `Unknown`                      | type      |
| `validateAdapterConfiguration` | function  |

## Adapter test kit

Import from `@beachside/adapter/testing`.

| Export                | Kind     |
| --------------------- | -------- |
| `adapterSuite`        | function |
| `AdapterSuiteFixture` | type     |
| `AdapterSuiteReport`  | type     |
| `filesystemSuite`     | function |
| `snapshotSuite`       | function |
| `SnapshotSuiteClient` | type     |
