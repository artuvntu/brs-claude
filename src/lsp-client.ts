import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as path from "path";
import * as fs from "fs";
import {
  InitializeParams,
  InitializeResult,
  DidOpenTextDocumentParams,
  HoverParams,
  Hover,
  DefinitionParams,
  Location,
  LocationLink,
  Diagnostic,
  PublishDiagnosticsParams,
} from "vscode-languageserver-protocol";

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export class LspClient extends EventEmitter {
  private process: ChildProcess | null = null;
  private nextId = 1;
  private pendingRequests = new Map<number, PendingRequest>();
  private buffer = "";
  private contentLength = -1;
  private initialized = false;
  private diagnosticsMap = new Map<string, Diagnostic[]>();
  private workspaceRoot: string | null = null;

  /**
   * Find the nearest bsconfig.json by walking up from the given file path.
   * Returns the directory containing bsconfig.json, or the file's directory as fallback.
   */
  static findWorkspaceRoot(filePath: string): string {
    let dir = path.dirname(path.resolve(filePath));
    const root = path.parse(dir).root;

    while (dir !== root) {
      if (fs.existsSync(path.join(dir, "bsconfig.json"))) {
        return dir;
      }
      dir = path.dirname(dir);
    }

    // Fallback: use the file's directory
    return path.dirname(path.resolve(filePath));
  }

  /**
   * Ensure the LSP is running with the correct workspace root for the given file.
   * Restarts the LSP if the workspace root has changed.
   */
  async ensureRunning(filePath: string): Promise<void> {
    const newRoot = LspClient.findWorkspaceRoot(filePath);

    if (this.initialized && this.workspaceRoot === newRoot) {
      return; // Already running with correct workspace
    }

    if (this.process) {
      this.log(`Workspace root changed: ${this.workspaceRoot} -> ${newRoot}`);
      await this.stop();
    }

    this.workspaceRoot = newRoot;
    await this.start();
  }

  async start(): Promise<void> {
    if (!this.workspaceRoot) {
      throw new Error("Workspace root not set. Call ensureRunning(filePath) instead.");
    }

    this.log(`Starting LSP server with: npx bsc --lsp --stdio`);
    this.log(`Workspace root: ${this.workspaceRoot}`);

    this.process = spawn("npx", ["bsc", "--lsp", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.workspaceRoot,
    });

    this.process.stderr?.on("data", (data: Buffer) => {
      this.log(`[bsc stderr] ${data.toString().trim()}`);
    });

    this.process.on("error", (err) => {
      this.log(`LSP process error: ${err.message}`);
      this.emit("error", err);
    });

    this.process.on("exit", (code, signal) => {
      this.log(`LSP process exited: code=${code}, signal=${signal}`);
      this.initialized = false;
    });

    this.process.stdout?.on("data", (data: Buffer) => {
      this.handleData(data.toString());
    });

    await this.initialize();
  }

  private handleData(data: string): void {
    this.buffer += data;

    while (true) {
      if (this.contentLength === -1) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;

        const header = this.buffer.substring(0, headerEnd);
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          this.log(`Invalid header: ${header}`);
          this.buffer = this.buffer.substring(headerEnd + 4);
          continue;
        }

        this.contentLength = parseInt(match[1], 10);
        this.buffer = this.buffer.substring(headerEnd + 4);
      }

      if (this.buffer.length < this.contentLength) return;

      const body = this.buffer.substring(0, this.contentLength);
      this.buffer = this.buffer.substring(this.contentLength);
      this.contentLength = -1;

      try {
        const message: JsonRpcMessage = JSON.parse(body);
        this.handleMessage(message);
      } catch (err) {
        this.log(`Failed to parse message: ${err}`);
      }
    }
  }

  private handleMessage(message: JsonRpcMessage): void {
    // Response to a request we sent
    if (message.id !== undefined && !message.method) {
      const pending = this.pendingRequests.get(message.id);
      if (pending) {
        this.pendingRequests.delete(message.id);
        if (message.error) {
          pending.reject(
            new Error(`LSP error ${message.error.code}: ${message.error.message}`)
          );
        } else {
          pending.resolve(message.result);
        }
      }
      return;
    }

    // Server-initiated request (has both id and method)
    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message);
      return;
    }

    // Notification from the server
    if (message.method === "textDocument/publishDiagnostics") {
      const params = message.params as PublishDiagnosticsParams;
      const uri = params.uri;
      this.diagnosticsMap.set(uri, params.diagnostics);
      this.emit("diagnostics", params);
    }
  }

  private handleServerRequest(message: JsonRpcMessage): void {
    this.log(`Server request: ${message.method} (id=${message.id})`);

    switch (message.method) {
      case "workspace/workspaceFolders": {
        const rootUri = `file://${this.workspaceRoot}`;
        this.sendMessage({
          jsonrpc: "2.0",
          id: message.id,
          result: [{ uri: rootUri, name: path.basename(this.workspaceRoot!) }],
        });
        break;
      }

      case "client/registerCapability": {
        // Accept all dynamic registrations
        this.sendMessage({
          jsonrpc: "2.0",
          id: message.id,
          result: null,
        });
        break;
      }

      case "workspace/configuration": {
        // Return empty config for each requested item
        const items = (message.params as { items: unknown[] })?.items || [];
        this.sendMessage({
          jsonrpc: "2.0",
          id: message.id,
          result: items.map(() => ({})),
        });
        break;
      }

      default: {
        this.log(`Unhandled server request: ${message.method}`);
        this.sendMessage({
          jsonrpc: "2.0",
          id: message.id,
          result: null,
        });
        break;
      }
    }
  }

  private sendMessage(message: JsonRpcMessage): void {
    if (!this.process?.stdin?.writable) {
      throw new Error("LSP process is not running");
    }

    const body = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
    this.process.stdin.write(header + body);
  }

  private sendRequest(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      this.sendMessage({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });

      // Timeout after 30 seconds
      setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          reject(new Error(`LSP request ${method} timed out`));
        }
      }, 30000);
    });
  }

  private sendNotification(method: string, params: unknown): void {
    this.sendMessage({
      jsonrpc: "2.0",
      method,
      params,
    });
  }

  private async initialize(): Promise<void> {
    const rootUri = `file://${this.workspaceRoot}`;

    const params: InitializeParams = {
      processId: process.pid,
      capabilities: {
        textDocument: {
          synchronization: {
            dynamicRegistration: false,
            willSave: false,
            willSaveWaitUntil: false,
            didSave: true,
          },
          hover: {
            dynamicRegistration: false,
            contentFormat: ["markdown", "plaintext"],
          },
          definition: {
            dynamicRegistration: false,
          },
          publishDiagnostics: {
            relatedInformation: true,
          },
        },
        workspace: {
          workspaceFolders: true,
        },
      },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.workspaceRoot!) }],
    };

    const result = (await this.sendRequest(
      "initialize",
      params
    )) as InitializeResult;
    this.log(`LSP initialized: ${JSON.stringify(result.capabilities?.textDocumentSync)}`);

    this.sendNotification("initialized", {});
    this.initialized = true;
    this.log("LSP client ready");
  }

  async openDocument(filePath: string): Promise<void> {
    const uri = `file://${path.resolve(filePath)}`;
    const content = fs.readFileSync(filePath, "utf-8");

    // Determine languageId from extension
    const ext = path.extname(filePath).toLowerCase();
    const languageId =
      ext === ".bs" ? "brighterscript" : ext === ".brs" ? "brightscript" : "brighterscript";

    const params: DidOpenTextDocumentParams = {
      textDocument: {
        uri,
        languageId,
        version: 1,
        text: content,
      },
    };

    this.sendNotification("textDocument/didOpen", params);
  }

  async getDiagnostics(filePath: string): Promise<Diagnostic[]> {
    await this.ensureRunning(filePath);
    const uri = `file://${path.resolve(filePath)}`;

    // Open the document to trigger diagnostics
    await this.openDocument(filePath);

    // Wait for diagnostics to arrive
    return new Promise((resolve) => {
      // Check if we already have diagnostics for this file
      const existing = this.diagnosticsMap.get(uri);

      const timeout = setTimeout(() => {
        this.removeListener("diagnostics", handler);
        // Return whatever we have (could be empty)
        resolve(this.diagnosticsMap.get(uri) || []);
      }, 10000);

      const handler = (params: PublishDiagnosticsParams) => {
        if (params.uri === uri) {
          clearTimeout(timeout);
          this.removeListener("diagnostics", handler);
          resolve(params.diagnostics);
        }
      };

      this.on("diagnostics", handler);

      // If we already got diagnostics before adding the listener, resolve immediately
      if (existing && existing !== this.diagnosticsMap.get(uri)) {
        clearTimeout(timeout);
        this.removeListener("diagnostics", handler);
        resolve(existing);
      }
    });
  }

  async getHover(
    filePath: string,
    line: number,
    character: number
  ): Promise<Hover | null> {
    await this.ensureRunning(filePath);
    const uri = `file://${path.resolve(filePath)}`;

    // Ensure document is open
    await this.openDocument(filePath);

    const params: HoverParams = {
      textDocument: { uri },
      position: { line, character },
    };

    const result = await this.sendRequest("textDocument/hover", params);
    return (result as Hover) || null;
  }

  async getDefinition(
    filePath: string,
    line: number,
    character: number
  ): Promise<Location | Location[] | LocationLink[] | null> {
    await this.ensureRunning(filePath);
    const uri = `file://${path.resolve(filePath)}`;

    // Ensure document is open
    await this.openDocument(filePath);

    const params: DefinitionParams = {
      textDocument: { uri },
      position: { line, character },
    };

    const result = await this.sendRequest("textDocument/definition", params);
    return (result as Location | Location[] | LocationLink[]) || null;
  }

  isReady(): boolean {
    return this.initialized;
  }

  private log(message: string): void {
    process.stderr.write(`[brs-claude] ${message}\n`);
  }

  async stop(): Promise<void> {
    if (this.process) {
      try {
        await this.sendRequest("shutdown", null);
        this.sendNotification("exit", null);
      } catch {
        // Process may already be dead
      }
      this.process.kill();
      this.process = null;
      this.initialized = false;
    }
  }
}
