# McpHub code map

Everything [`McpHub.ts`](./McpHub.ts) reaches, and everything that reaches it. Links are relative to this folder and carry line anchors, which were accurate at v3.54.0 (`b867ec914`) and will drift as the files change.

- [1. The map](#1-the-map)
- [2. Lifecycle: who creates and destroys the hub](#2-lifecycle-who-creates-and-destroys-the-hub)
- [3. What McpHub depends on](#3-what-mcphub-depends-on)
- [4. Who calls McpHub](#4-who-calls-mcphub)
- [5. Webview round trip](#5-webview-round-trip)
- [6. Tool call round trip](#6-tool-call-round-trip)
- [7. Second-order reach](#7-second-order-reach)
- [8. Tests](#8-tests)

## 1. The map

Solid arrows are direct imports or method calls. Dashed arrows are indirect: data that originates in the hub and travels on as messages, state or files.

```mermaid
flowchart LR
    subgraph HOST["Extension host"]
        EXT["extension.ts"]
        CP["ClineProvider"]
        WMH["webviewMessageHandler"]
    end

    subgraph AGENT["Agent loop (src/core)"]
        TASK["Task"]
        PROMPT["System prompt<br/>system.ts, capabilities.ts"]
        TOOLS["Tool catalogue<br/>build-tools, mcp_server,<br/>filter-tools-for-mode"]
        PAM["presentAssistantMessage"]
        EXEC["UseMcpToolTool<br/>accessMcpResourceTool"]
        AA["auto-approval"]
    end

    subgraph MCP["src/services/mcp"]
        MGR["McpServerManager<br/>(singleton)"]
        HUB(["McpHub"])
    end

    subgraph DEPS["Hub dependencies"]
        TYPES["@roo-code/types<br/>mcp.ts"]
        UTILS["utils: mcp-name, config,<br/>safeWriteJson, fs, path"]
        I18N["i18n mcp.json"]
        SDK["MCP SDK client<br/>+ 3 transports"]
        WATCH["chokidar +<br/>vscode watchers"]
    end

    subgraph OUT["Outside the process"]
        GCFG[("mcp_settings.json<br/>global")]
        PCFG[(".roo/mcp.json<br/>project")]
        SRV{{"MCP servers<br/>stdio / SSE / streamable-http"}}
    end

    subgraph UI["webview-ui"]
        CTX["ExtensionStateContext"]
        VIEW["McpView + rows"]
        CHAT["ChatRow / McpExecution"]
    end

    EXT -->|cleanup| MGR
    CP -->|getInstance| MGR
    TASK -->|getInstance| MGR
    MGR -->|new, dispose| HUB
    CP -->|register / unregister,<br/>getAllServers| HUB
    WMH -->|10 message cases| HUB
    TASK -->|getServers, isConnecting| HUB
    PROMPT -->|getServers| HUB
    TOOLS -->|getServers| HUB
    PAM -->|findServerNameBySanitizedName| HUB
    EXEC -->|callTool, readResource,<br/>getAllServers| HUB

    HUB --> TYPES
    HUB --> UTILS
    HUB --> I18N
    HUB --> SDK
    HUB --> WATCH
    HUB -->|WeakRef: cwd, getState,<br/>postMessageToWebview| CP
    HUB <-->|read / safeWriteJson| GCFG
    HUB <-->|read / safeWriteJson| PCFG
    WATCH -.->|change events| HUB
    SDK <-->|JSON-RPC| SRV

    HUB -.->|mcpServers message| CTX
    CTX -.-> VIEW
    CTX -.-> CHAT
    VIEW -.->|postMessage| WMH
    CP -.->|state.mcpServers| AA
    EXEC -.->|mcpExecutionStatus| CHAT
```

The same map as links, read left to right:

| Callers                                                                                      | Hub surface                                    | Dependencies                                                            | External                                                        |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------- |
| [`extension.ts`](../../extension.ts#L300)                                                    | [`McpServerManager`](./McpServerManager.ts#L9) | [`@roo-code/types` mcp.ts](../../../packages/types/src/mcp.ts)          | [`mcp_settings.json`](../../shared/globalFileNames.ts) (global) |
| [`ClineProvider.ts`](../../core/webview/ClineProvider.ts#L190)                               | [`McpHub` class](./McpHub.ts#L150)             | [`utils/mcp-name.ts`](../../utils/mcp-name.ts)                          | `.roo/mcp.json` (project)                                       |
| [`webviewMessageHandler.ts`](../../core/webview/webviewMessageHandler.ts#L1249)              | [`ServerConfigSchema`](./McpHub.ts#L143)       | [`utils/config.ts`](../../utils/config.ts#L35)                          | stdio child processes                                           |
| [`Task.ts`](../../core/task/Task.ts#L3644)                                                   | [`McpConnection`](./McpHub.ts#L58)             | [`utils/safeWriteJson.ts`](../../utils/safeWriteJson.ts)                | SSE endpoints                                                   |
| [`build-tools.ts`](../../core/task/build-tools.ts#L95)                                       | [`DisableReason`](./McpHub.ts#L61)             | [`utils/fs.ts`](../../utils/fs.ts#L40)                                  | streamable-http endpoints                                       |
| [`system.ts`](../../core/prompts/system.ts#L69)                                              |                                                | [`utils/path.ts`](../../utils/path.ts#L54)                              |                                                                 |
| [`capabilities.ts`](../../core/prompts/sections/capabilities.ts#L3)                          |                                                | [`i18n`](../../i18n/locales/en/mcp.json)                                |                                                                 |
| [`mcp_server.ts`](../../core/prompts/tools/native-tools/mcp_server.ts#L14)                   |                                                | [`ClineProvider`](../../core/webview/ClineProvider.ts) (back-reference) |                                                                 |
| [`filter-tools-for-mode.ts`](../../core/prompts/tools/filter-tools-for-mode.ts#L335)         |                                                | [npm packages](../../package.json#L436)                                 |                                                                 |
| [`presentAssistantMessage.ts`](../../core/assistant-message/presentAssistantMessage.ts#L241) |                                                |                                                                         |                                                                 |
| [`UseMcpToolTool.ts`](../../core/tools/UseMcpToolTool.ts#L149)                               |                                                |                                                                         |                                                                 |
| [`accessMcpResourceTool.ts`](../../core/tools/accessMcpResourceTool.ts#L53)                  |                                                |                                                                         |                                                                 |
| [`generateSystemPrompt.ts`](../../core/webview/generateSystemPrompt.ts#L46)                  |                                                |                                                                         |                                                                 |

## 2. Lifecycle: who creates and destroys the hub

There is one hub per extension host, shared by every webview. [`McpServerManager`](./McpServerManager.ts) owns the instance; the hub separately counts its clients and disposes itself when the count reaches zero.

```mermaid
sequenceDiagram
    participant CP as ClineProvider
    participant MGR as McpServerManager
    participant HUB as McpHub
    participant EXT as extension.ts

    CP->>MGR: getInstance(context, provider)
    MGR->>HUB: new McpHub(provider)
    Note over HUB: start both config watchers,<br/>connect global + project servers
    MGR->>HUB: waitUntilReady()
    MGR-->>CP: hub
    CP->>HUB: registerClient() (refCount++)
    Note over CP,HUB: ... session ...
    CP->>HUB: unregisterClient() (refCount--)
    HUB->>HUB: dispose() when refCount <= 0
    CP->>MGR: unregisterProvider(this)
    EXT->>MGR: cleanup(context) on deactivate
    MGR->>HUB: dispose()
```

| Step                                             | Where                                                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Provider requests the singleton                  | [`ClineProvider.ts:190`](../../core/webview/ClineProvider.ts#L190)                                                     |
| Promise-locked creation                          | [`McpServerManager.getInstance`](./McpServerManager.ts#L20)                                                            |
| Constructor starts watchers and initial connects | [`McpHub.ts:166`](./McpHub.ts#L166)                                                                                    |
| Wait for initial connection attempts             | [`waitUntilReady`](./McpHub.ts#L181)                                                                                   |
| Reference counting                               | [`registerClient`](./McpHub.ts#L188), [`unregisterClient`](./McpHub.ts#L197)                                           |
| Provider teardown                                | [`ClineProvider.ts:577`](../../core/webview/ClineProvider.ts#L577), [`:590`](../../core/webview/ClineProvider.ts#L590) |
| Extension deactivate                             | [`extension.ts:300`](../../extension.ts#L300) → [`McpServerManager.cleanup`](./McpServerManager.ts#L78)                |
| Close clients, transports and watchers           | [`dispose`](./McpHub.ts#L1949)                                                                                         |

`Task` also goes through the manager rather than the provider's cached field, so that it waits for initialization: [`Task.ts:1855`](../../core/task/Task.ts#L1855) and [`Task.ts:3644`](../../core/task/Task.ts#L3644).

[`McpServerManager.notifyProviders`](./McpServerManager.ts#L67) has no callers. The hub only notifies the single provider it was constructed with, through its `WeakRef` ([`McpHub.ts:1408`](./McpHub.ts#L1408)).

## 3. What McpHub depends on

### In-repo imports

| Import                                                              | Symbols used                                                                                                                                                                                                                                                                                                                                              | Used for                                                                                        |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [`@roo-code/types`](../../../packages/types/src/mcp.ts#L54)         | `McpServer`, `McpTool`, `McpResource`, `McpResourceTemplate`, `McpResourceResponse`, `McpToolCallResponse`                                                                                                                                                                                                                                                | The shape of everything the hub hands out                                                       |
| [`core/webview/ClineProvider`](../../core/webview/ClineProvider.ts) | [`cwd`](../../core/webview/ClineProvider.ts#L2771), [`getState`](../../core/webview/ClineProvider.ts#L2126), [`ensureSettingsDirectoryExists`](../../core/webview/ClineProvider.ts#L1567), [`ensureMcpServersDirectoryExists`](../../core/webview/ClineProvider.ts#L1544), [`postMessageToWebview`](../../core/webview/ClineProvider.ts#L1045), `context` | Workspace path, the `mcpEnabled` flag, settings locations, pushing server lists, client version |
| [`shared/globalFileNames`](../../shared/globalFileNames.ts)         | `GlobalFileNames.mcpSettings`                                                                                                                                                                                                                                                                                                                             | Name of the global config file                                                                  |
| [`utils/mcp-name`](../../utils/mcp-name.ts#L90)                     | [`sanitizeMcpName`](../../utils/mcp-name.ts#L90), [`toolNamesMatch`](../../utils/mcp-name.ts#L188)                                                                                                                                                                                                                                                        | Registry that maps API-safe names back to real server names                                     |
| [`utils/config`](../../utils/config.ts#L35)                         | `injectVariables`                                                                                                                                                                                                                                                                                                                                         | `${env:…}` and `${workspaceFolder}` substitution in server configs                              |
| [`utils/safeWriteJson`](../../utils/safeWriteJson.ts)               | `safeWriteJson`                                                                                                                                                                                                                                                                                                                                           | Atomic writes of both config files                                                              |
| [`utils/fs`](../../utils/fs.ts#L40)                                 | `fileExistsAtPath`                                                                                                                                                                                                                                                                                                                                        | Detecting and creating config files                                                             |
| [`utils/path`](../../utils/path.ts#L54)                             | [`arePathsEqual`](../../utils/path.ts#L54), [`getWorkspacePath`](../../utils/path.ts#L114)                                                                                                                                                                                                                                                                | Watcher path matching, fallback workspace root                                                  |
| [`i18n`](../../i18n/locales/en/mcp.json)                            | `t("mcp:…")`                                                                                                                                                                                                                                                                                                                                              | Every toast the hub shows                                                                       |

### External packages

Versions are pinned in [`src/package.json`](../../package.json#L436).

| Package                        | Used at                                                                                                               | Purpose                                                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `@modelcontextprotocol/client` | [`Client`](./McpHub.ts#L679), [stdio](./McpHub.ts#L715), [streamable-http](./McpHub.ts#L774), [SSE](./McpHub.ts#L818) | SDK v2 client and the three transports; negotiates the protocol version (`auto`; SSE stays on the legacy handshake) |
| `reconnecting-eventsource`     | [`McpHub.ts:817`](./McpHub.ts#L817)                                                                                   | Replaces `global.EventSource` for SSE reconnects                                                                    |
| `chokidar`                     | [`setupFileWatcher`](./McpHub.ts#L1178)                                                                               | Restart a stdio server when its `watchPaths` or entry file change                                                   |
| `zod` (`zod/v4`)               | [`ServerConfigSchema`](./McpHub.ts#L134), [`validateServerConfig`](./McpHub.ts#L206)                                  | Config validation and transport-type inference                                                                      |
| `fast-deep-equal`              | [`updateServerConnections`](./McpHub.ts#L1109)                                                                        | Skip reconnects when a config did not change                                                                        |
| `delay`                        | [`restartConnection`](./McpHub.ts#L1254)                                                                              | Pause before reconnecting                                                                                           |

### VS Code API

| API                                     | Used at                                                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `workspace.createFileSystemWatcher`     | [global config](./McpHub.ts#L510), [project config](./McpHub.ts#L362)                                       |
| `workspace.onDidChangeWorkspaceFolders` | [`setupWorkspaceFoldersWatcher`](./McpHub.ts#L284)                                                          |
| `workspace.workspaceFolders`            | default `cwd` for stdio servers ([`:96`](./McpHub.ts#L96)), variable injection ([`:703`](./McpHub.ts#L703)) |
| `window.show*Message`                   | error and info toasts throughout, for example [`:332`](./McpHub.ts#L332) and [`:1268`](./McpHub.ts#L1268)   |

### Files on disk

| File                                                           | Read                                                                                   | Written                                                                                                                                                                                        | Watched                                    |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Global `mcp_settings.json` in the extension settings directory | [`initializeMcpServers`](./McpHub.ts#L546), [`fetchToolsList`](./McpHub.ts#L980)       | Created by [`getMcpSettingsFilePath`](./McpHub.ts#L487); edited by [`updateServerConfig`](./McpHub.ts#L1545), [`updateServerToolList`](./McpHub.ts#L1780), [`deleteServer`](./McpHub.ts#L1643) | [`watchMcpSettingsFile`](./McpHub.ts#L510) |
| Project `.roo/mcp.json`                                        | [`getProjectMcpPath`](./McpHub.ts#L594), [`updateProjectMcpServers`](./McpHub.ts#L407) | Same three writers                                                                                                                                                                             | [`watchProjectMcpFile`](./McpHub.ts#L362)  |

Changes from either watcher are debounced in [`debounceConfigChange`](./McpHub.ts#L301) and applied in [`handleConfigFileChange`](./McpHub.ts#L324). The hub's own writes set `isProgrammaticUpdate` so that they do not trigger a reload ([`:1609`](./McpHub.ts#L1609), [`:1845`](./McpHub.ts#L1845)).

## 4. Who calls McpHub

Every public member of the hub and its production callers.

| Hub member                                                                | Callers                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`waitUntilReady`](./McpHub.ts#L181)                                      | [`McpServerManager.ts:41`](./McpServerManager.ts#L41)                                                                                                                                                                                                                              |
| [`registerClient`](./McpHub.ts#L188)                                      | [`ClineProvider.ts:193`](../../core/webview/ClineProvider.ts#L193)                                                                                                                                                                                                                 |
| [`unregisterClient`](./McpHub.ts#L197)                                    | [`ClineProvider.ts:577`](../../core/webview/ClineProvider.ts#L577)                                                                                                                                                                                                                 |
| [`getServers`](./McpHub.ts#L453) (enabled only, project wins over global) | [`Task.ts:1860`](../../core/task/Task.ts#L1860), [`system.ts:69`](../../core/prompts/system.ts#L69), [`mcp_server.ts:19`](../../core/prompts/tools/native-tools/mcp_server.ts#L19), [`filter-tools-for-mode.ts:336`](../../core/prompts/tools/filter-tools-for-mode.ts#L336)       |
| [`getAllServers`](./McpHub.ts#L473) (every server, any state)             | [`ClineProvider.ts:2062`](../../core/webview/ClineProvider.ts#L2062), [`:2198`](../../core/webview/ClineProvider.ts#L2198), [`webviewMessageHandler.ts:543`](../../core/webview/webviewMessageHandler.ts#L543), [`UseMcpToolTool.ts:157`](../../core/tools/UseMcpToolTool.ts#L157) |
| [`getMcpSettingsFilePath`](./McpHub.ts#L487)                              | [`webviewMessageHandler.ts:1250`](../../core/webview/webviewMessageHandler.ts#L1250)                                                                                                                                                                                               |
| [`findServerNameBySanitizedName`](./McpHub.ts#L958)                       | [`presentAssistantMessage.ts:244`](../../core/assistant-message/presentAssistantMessage.ts#L244)                                                                                                                                                                                   |
| [`restartConnection`](./McpHub.ts#L1254)                                  | [`webviewMessageHandler.ts:1304`](../../core/webview/webviewMessageHandler.ts#L1304)                                                                                                                                                                                               |
| [`refreshAllConnections`](./McpHub.ts#L1296)                              | [`webviewMessageHandler.ts:1366`](../../core/webview/webviewMessageHandler.ts#L1366)                                                                                                                                                                                               |
| [`toggleServerDisabled`](./McpHub.ts#L1430)                               | [`webviewMessageHandler.ts:1346`](../../core/webview/webviewMessageHandler.ts#L1346)                                                                                                                                                                                               |
| [`updateServerTimeout`](./McpHub.ts#L1621)                                | [`webviewMessageHandler.ts:1846`](../../core/webview/webviewMessageHandler.ts#L1846)                                                                                                                                                                                               |
| [`deleteServer`](./McpHub.ts#L1643)                                       | [`webviewMessageHandler.ts:1290`](../../core/webview/webviewMessageHandler.ts#L1290)                                                                                                                                                                                               |
| [`readResource`](./McpHub.ts#L1711)                                       | [`accessMcpResourceTool.ts:53`](../../core/tools/accessMcpResourceTool.ts#L53)                                                                                                                                                                                                     |
| [`callTool`](./McpHub.ts#L1730)                                           | [`UseMcpToolTool.ts:311`](../../core/tools/UseMcpToolTool.ts#L311)                                                                                                                                                                                                                 |
| [`toggleToolAlwaysAllow`](./McpHub.ts#L1862)                              | [`webviewMessageHandler.ts:1312`](../../core/webview/webviewMessageHandler.ts#L1312)                                                                                                                                                                                               |
| [`toggleToolEnabledForPrompt`](./McpHub.ts#L1879)                         | [`webviewMessageHandler.ts:1329`](../../core/webview/webviewMessageHandler.ts#L1329)                                                                                                                                                                                               |
| [`handleMcpEnabledChange`](./McpHub.ts#L1901)                             | [`webviewMessageHandler.ts:711`](../../core/webview/webviewMessageHandler.ts#L711)                                                                                                                                                                                                 |
| [`isConnecting`](./McpHub.ts#L158) (field)                                | [`Task.ts:3651`](../../core/task/Task.ts#L3651)                                                                                                                                                                                                                                    |
| [`dispose`](./McpHub.ts#L1949)                                            | [`McpServerManager.ts:80`](./McpServerManager.ts#L80), self via `unregisterClient`                                                                                                                                                                                                 |

Files that only pass the hub along or use its type:

| File                                                                           | Role                                                        |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| [`ClineProvider.getMcpHub`](../../core/webview/ClineProvider.ts#L2410)         | The accessor every other caller goes through                |
| [`generateSystemPrompt.ts:46`](../../core/webview/generateSystemPrompt.ts#L46) | Passes the hub to the prompt builder only when `mcpEnabled` |
| [`build-tools.ts:95`](../../core/task/build-tools.ts#L95)                      | Passes the hub to tool filtering and to `getMcpServerTools` |
| [`capabilities.ts:3`](../../core/prompts/sections/capabilities.ts#L3)          | Adds the MCP sentence to the prompt when a hub is present   |

## 5. Webview round trip

The hub pushes the server list to the UI after every state change through [`notifyWebviewOfServerChanges`](./McpHub.ts#L1366). The UI sends commands back as webview messages.

```mermaid
flowchart LR
    VIEW["McpView / McpToolRow /<br/>McpEnabledToggle"] -->|vscode.postMessage| WMH["webviewMessageHandler"]
    WMH -->|provider.getMcpHub| HUB(["McpHub"])
    HUB -->|edit config, reconnect| HUB
    HUB -->|"postMessageToWebview<br/>type: mcpServers"| CTX["ExtensionStateContext"]
    CTX -->|useExtensionState| VIEW
```

| Webview message                    | Sent from                                                                                    | Handler                                                      | Hub method                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| `webviewDidLaunch`                 | app start                                                                                    | [`:528`](../../core/webview/webviewMessageHandler.ts#L528)   | [`getAllServers`](./McpHub.ts#L473)                         |
| `updateSettings` with `mcpEnabled` | [`McpEnabledToggle.tsx:20`](../../../webview-ui/src/components/mcp/McpEnabledToggle.tsx#L20) | [`:708`](../../core/webview/webviewMessageHandler.ts#L708)   | [`handleMcpEnabledChange`](./McpHub.ts#L1901)               |
| `openMcpSettings`                  | [`McpView.tsx:112`](../../../webview-ui/src/components/mcp/McpView.tsx#L112)                 | [`:1249`](../../core/webview/webviewMessageHandler.ts#L1249) | [`getMcpSettingsFilePath`](./McpHub.ts#L487)                |
| `openProjectMcpSettings`           | [`McpView.tsx:121`](../../../webview-ui/src/components/mcp/McpView.tsx#L121)                 | [`:1258`](../../core/webview/webviewMessageHandler.ts#L1258) | None directly. The hub's project watcher picks up the file. |
| `refreshAllMcpServers`             | [`McpView.tsx:130`](../../../webview-ui/src/components/mcp/McpView.tsx#L130)                 | [`:1362`](../../core/webview/webviewMessageHandler.ts#L1362) | [`refreshAllConnections`](./McpHub.ts#L1296)                |
| `restartMcpServer`                 | [`McpView.tsx:205`](../../../webview-ui/src/components/mcp/McpView.tsx#L205)                 | [`:1302`](../../core/webview/webviewMessageHandler.ts#L1302) | [`restartConnection`](./McpHub.ts#L1254)                    |
| `updateMcpTimeout`                 | [`McpView.tsx:215`](../../../webview-ui/src/components/mcp/McpView.tsx#L215)                 | [`:1846`](../../core/webview/webviewMessageHandler.ts#L1846) | [`updateServerTimeout`](./McpHub.ts#L1621)                  |
| `deleteMcpServer`                  | [`McpView.tsx:224`](../../../webview-ui/src/components/mcp/McpView.tsx#L224)                 | [`:1283`](../../core/webview/webviewMessageHandler.ts#L1283) | [`deleteServer`](./McpHub.ts#L1643)                         |
| `toggleMcpServer`                  | [`McpView.tsx:299`](../../../webview-ui/src/components/mcp/McpView.tsx#L299)                 | [`:1346`](../../core/webview/webviewMessageHandler.ts#L1346) | [`toggleServerDisabled`](./McpHub.ts#L1430)                 |
| `toggleToolAlwaysAllow`            | [`McpToolRow.tsx:23`](../../../webview-ui/src/components/mcp/McpToolRow.tsx#L23)             | [`:1312`](../../core/webview/webviewMessageHandler.ts#L1312) | [`toggleToolAlwaysAllow`](./McpHub.ts#L1862)                |
| `toggleToolEnabledForPrompt`       | [`McpToolRow.tsx:34`](../../../webview-ui/src/components/mcp/McpToolRow.tsx#L34)             | [`:1329`](../../core/webview/webviewMessageHandler.ts#L1329) | [`toggleToolEnabledForPrompt`](./McpHub.ts#L1879)           |

The message names are declared in [`vscode-extension-host.ts`](../../../packages/types/src/vscode-extension-host.ts#L423). The `mcpServers` reply lands in [`ExtensionStateContext.tsx:365`](../../../webview-ui/src/context/ExtensionStateContext.tsx#L365). `McpView` is mounted as the `mcp` tab of [`SettingsView.tsx:859`](../../../webview-ui/src/components/settings/SettingsView.tsx#L859).

## 6. Tool call round trip

How a model's tool call reaches an MCP server and comes back.

```mermaid
sequenceDiagram
    participant LLM as Model
    participant P as NativeToolCallParser
    participant PAM as presentAssistantMessage
    participant T as UseMcpToolTool
    participant HUB as McpHub
    participant S as MCP server

    Note over LLM: tools offered as mcp--server--tool<br/>(built from hub.getServers)
    LLM->>P: tool call "mcp--server--tool"
    P->>PAM: McpToolUse block
    PAM->>HUB: findServerNameBySanitizedName
    PAM->>T: synthetic use_mcp_tool
    T->>HUB: getAllServers (validate server + tool)
    T->>T: askApproval("use_mcp_server")
    T->>HUB: callTool(server, tool, args)
    HUB->>S: tools/call (per-server timeout)
    S-->>HUB: result
    HUB-->>T: McpToolCallResponse
    T-->>LLM: tool_result
```

| Stage                                                     | Where                                                                                                                                                                                                                |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool definitions built from connected servers             | [`getMcpServerTools`](../../core/prompts/tools/native-tools/mcp_server.ts#L14), named by [`buildMcpToolName`](../../utils/mcp-name.ts#L127)                                                                          |
| Tools filtered by mode                                    | [`build-tools.ts:128`](../../core/task/build-tools.ts#L128)                                                                                                                                                          |
| `access_mcp_resource` hidden when no server has resources | [`filter-tools-for-mode.ts:305`](../../core/prompts/tools/filter-tools-for-mode.ts#L305)                                                                                                                             |
| Wait for the hub before building the prompt               | [`Task.ts:3634`](../../core/task/Task.ts#L3634)                                                                                                                                                                      |
| Too-many-tools check                                      | [`Task.ts:1843`](../../core/task/Task.ts#L1843), [`countEnabledMcpTools`](../../../packages/types/src/mcp.ts#L161)                                                                                                   |
| Prefixed tool name recognised                             | [`NativeToolCallParser.ts:260`](../../core/assistant-message/NativeToolCallParser.ts#L260)                                                                                                                           |
| Sanitized server name resolved                            | [`presentAssistantMessage.ts:241`](../../core/assistant-message/presentAssistantMessage.ts#L241) → [`findServerNameBySanitizedName`](./McpHub.ts#L958)                                                               |
| Server and tool validated                                 | [`UseMcpToolTool.validateToolExists`](../../core/tools/UseMcpToolTool.ts#L140)                                                                                                                                       |
| Approval                                                  | [`UseMcpToolTool.ts:63`](../../core/tools/UseMcpToolTool.ts#L63), decided by [`auto-approval/index.ts:92`](../../core/auto-approval/index.ts#L92) and [`isMcpToolAlwaysAllowed`](../../core/auto-approval/mcp.ts#L3) |
| Execution                                                 | [`UseMcpToolTool.ts:311`](../../core/tools/UseMcpToolTool.ts#L311) → [`callTool`](./McpHub.ts#L1730)                                                                                                                 |
| Resource read                                             | [`accessMcpResourceTool.ts:53`](../../core/tools/accessMcpResourceTool.ts#L53) → [`readResource`](./McpHub.ts#L1711)                                                                                                 |
| Live status to the chat row                               | [`UseMcpToolTool.ts:253`](../../core/tools/UseMcpToolTool.ts#L253) → [`McpExecution.tsx:138`](../../../webview-ui/src/components/chat/McpExecution.tsx#L138)                                                         |

Auto-approval never calls the hub. It reads the `alwaysAllow` flag that [`fetchToolsList`](./McpHub.ts#L980) stamped onto each tool, from the `mcpServers` copy that `getState` returns ([`ClineProvider.ts:2198`](../../core/webview/ClineProvider.ts#L2198)), fetched at [`Task.ts:1320`](../../core/task/Task.ts#L1320).

## 7. Second-order reach

These files never import the hub. They consume data it produced or share a contract with it.

| Area                  | Files                                                                                                                                                                                                                                                                                                                                                                                                 | Connection                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Shared types          | [`mcp.ts`](../../../packages/types/src/mcp.ts), [`vscode-extension-host.ts`](../../../packages/types/src/vscode-extension-host.ts#L130), [`message.ts`](../../../packages/types/src/message.ts#L37), [`tool.ts`](../../../packages/types/src/tool.ts#L37), [`global-settings.ts`](../../../packages/types/src/global-settings.ts#L190)                                                                | Server and tool shapes, message names, the `use_mcp_server` ask, the `mcpEnabled` and `alwaysAllowMcp` settings |
| Tool shapes           | [`shared/tools.ts`](../../shared/tools.ts#L155)                                                                                                                                                                                                                                                                                                                                                       | `McpToolUse` and the `mcp` tool group                                                                           |
| Naming contract       | [`utils/mcp-name.ts`](../../utils/mcp-name.ts)                                                                                                                                                                                                                                                                                                                                                        | The `mcp--server--tool` format shared by the hub, the parser and the tool builder                               |
| API providers         | [`base-provider.ts`](../../api/providers/base-provider.ts#L39), [`openai-native.ts`](../../api/providers/openai-native.ts#L381), [`openai-codex.ts`](../../api/providers/openai-codex.ts#L323), [`xai.ts`](../../api/providers/xai.ts#L72)                                                                                                                                                            | `isMcpTool` turns off strict schemas for hub-sourced tools                                                      |
| Settings UI           | [`McpView.tsx`](../../../webview-ui/src/components/mcp/McpView.tsx), [`McpToolRow.tsx`](../../../webview-ui/src/components/mcp/McpToolRow.tsx), [`McpResourceRow.tsx`](../../../webview-ui/src/components/mcp/McpResourceRow.tsx), [`McpErrorRow.tsx`](../../../webview-ui/src/components/mcp/McpErrorRow.tsx), [`McpEnabledToggle.tsx`](../../../webview-ui/src/components/mcp/McpEnabledToggle.tsx) | Render the `McpServer[]` the hub pushes, including its `errorHistory`                                           |
| Chat UI               | [`ChatRow.tsx`](../../../webview-ui/src/components/chat/ChatRow.tsx#L1592), [`ChatView.tsx`](../../../webview-ui/src/components/chat/ChatView.tsx#L354), [`McpExecution.tsx`](../../../webview-ui/src/components/chat/McpExecution.tsx), [`utils/mcp.ts`](../../../webview-ui/src/utils/mcp.ts)                                                                                                       | Approval prompts and results, looked up against `mcpServers`                                                    |
| Tool-count warning    | [`useTooManyTools.ts`](../../../webview-ui/src/hooks/useTooManyTools.ts#L33), [`TooManyToolsWarning.tsx`](../../../webview-ui/src/components/chat/TooManyToolsWarning.tsx)                                                                                                                                                                                                                            | Counts enabled tools in `mcpServers`                                                                            |
| Message consolidation | [`consolidateCommands.ts`](../../../packages/core/src/message-utils/consolidateCommands.ts#L39)                                                                                                                                                                                                                                                                                                       | Folds `use_mcp_server` asks together with their responses                                                       |
| CLI app               | [`ask-dispatcher.ts`](../../../apps/cli/src/agent/ask-dispatcher.ts#L447), [`json-event-emitter.ts`](../../../apps/cli/src/agent/json-event-emitter.ts#L615), [`agent-state.ts`](../../../apps/cli/src/agent/agent-state.ts#L224)                                                                                                                                                                     | Handles the same asks without a webview                                                                         |
| User docs             | [`apps/docs/docs/features/mcp/`](../../../apps/docs/docs/features/mcp/overview.md)                                                                                                                                                                                                                                                                                                                    | Describes the config files and transports the hub implements                                                    |

## 8. Tests

| Test                                                                                                                                                                                                                                                  | Covers                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| [`McpHub.spec.ts`](./__tests__/McpHub.spec.ts)                                                                                                                                                                                                        | The hub itself                          |
| [`extension.spec.ts`](../../__tests__/extension.spec.ts)                                                                                                                                                                                              | Cleanup on deactivate                   |
| [`ClineProvider.spec.ts`](../../core/webview/__tests__/ClineProvider.spec.ts) and its sibling provider specs                                                                                                                                          | Hub mocked behind the provider          |
| [`webviewMessageHandler.spec.ts`](../../core/webview/__tests__/webviewMessageHandler.spec.ts)                                                                                                                                                         | Message cases that call the hub         |
| [`useMcpToolTool.spec.ts`](../../core/tools/__tests__/useMcpToolTool.spec.ts)                                                                                                                                                                         | Validation, approval and `callTool`     |
| [`mcp_server.spec.ts`](../../core/prompts/tools/native-tools/__tests__/mcp_server.spec.ts)                                                                                                                                                            | Tool definitions from `getServers`      |
| [`system-prompt.spec.ts`](../../core/prompts/__tests__/system-prompt.spec.ts), [`sections.spec.ts`](../../core/prompts/__tests__/sections.spec.ts), [`add-custom-instructions.spec.ts`](../../core/prompts/__tests__/add-custom-instructions.spec.ts) | Prompt with and without a hub           |
| [`NativeToolCallParser.spec.ts`](../../core/assistant-message/__tests__/NativeToolCallParser.spec.ts), [`presentAssistantMessage-custom-tool.spec.ts`](../../core/assistant-message/__tests__/presentAssistantMessage-custom-tool.spec.ts)            | Prefixed tool-call parsing and dispatch |
| [`Task.spec.ts`](../../core/task/__tests__/Task.spec.ts)                                                                                                                                                                                              | Task with the manager mocked            |
| [`mcp-name.spec.ts`](../../utils/__tests__/mcp-name.spec.ts)                                                                                                                                                                                          | Naming contract                         |
| [`McpToolRow.spec.tsx`](../../../webview-ui/src/components/mcp/__tests__/McpToolRow.spec.tsx)                                                                                                                                                         | Tool-row toggles                        |
| [`use-mcp-tool.test.ts`](../../../apps/vscode-e2e/src/suite/tools/use-mcp-tool.test.ts)                                                                                                                                                               | End to end                              |
