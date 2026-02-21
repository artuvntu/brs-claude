import { LspClient } from "./lsp-client.js";
import {
  Diagnostic,
  DiagnosticSeverity,
  Location,
  LocationLink,
  Hover,
  MarkupContent,
} from "vscode-languageserver-protocol";

function severityToString(severity?: DiagnosticSeverity): string {
  switch (severity) {
    case DiagnosticSeverity.Error:
      return "error";
    case DiagnosticSeverity.Warning:
      return "warning";
    case DiagnosticSeverity.Information:
      return "info";
    case DiagnosticSeverity.Hint:
      return "hint";
    default:
      return "unknown";
  }
}

function formatDiagnostics(diagnostics: Diagnostic[]): string {
  if (diagnostics.length === 0) {
    return "No diagnostics found. The file appears to be error-free.";
  }

  return diagnostics
    .map((d) => {
      const severity = severityToString(d.severity);
      const line = d.range.start.line + 1; // Convert 0-indexed to 1-indexed
      const col = d.range.start.character + 1;
      const source = d.source ? ` [${d.source}]` : "";
      const code = d.code ? ` (${d.code})` : "";
      return `${severity}${source}${code} at line ${line}, col ${col}: ${d.message}`;
    })
    .join("\n");
}

function formatHover(hover: Hover | null): string {
  if (!hover) {
    return "No hover information available at this position.";
  }

  const contents = hover.contents;

  if (typeof contents === "string") {
    return contents;
  }

  if (MarkupContent.is(contents)) {
    return contents.value;
  }

  // MarkedString (deprecated but still possible)
  if ("language" in contents && "value" in contents) {
    return `\`\`\`${(contents as { language: string; value: string }).language}\n${(contents as { language: string; value: string }).value}\n\`\`\``;
  }

  // Array of MarkedStrings
  if (Array.isArray(contents)) {
    return contents
      .map((c) => {
        if (typeof c === "string") return c;
        if ("language" in c && "value" in c)
          return `\`\`\`${c.language}\n${c.value}\n\`\`\``;
        return String(c);
      })
      .join("\n\n");
  }

  return String(contents);
}

function uriToPath(uri: string): string {
  return uri.replace(/^file:\/\//, "");
}

function formatDefinition(
  result: Location | Location[] | LocationLink[] | null
): string {
  if (!result) {
    return "No definition found at this position.";
  }

  const locations: Array<{ uri: string; line: number; character: number }> = [];

  if (Array.isArray(result)) {
    for (const item of result) {
      if ("targetUri" in item) {
        // LocationLink
        const link = item as LocationLink;
        locations.push({
          uri: link.targetUri,
          line: link.targetRange.start.line + 1,
          character: link.targetRange.start.character + 1,
        });
      } else {
        // Location
        const loc = item as Location;
        locations.push({
          uri: loc.uri,
          line: loc.range.start.line + 1,
          character: loc.range.start.character + 1,
        });
      }
    }
  } else {
    // Single Location
    locations.push({
      uri: result.uri,
      line: result.range.start.line + 1,
      character: result.range.start.character + 1,
    });
  }

  if (locations.length === 0) {
    return "No definition found at this position.";
  }

  return locations
    .map((loc) => `${uriToPath(loc.uri)}:${loc.line}:${loc.character}`)
    .join("\n");
}

export const toolDefinitions = [
  {
    name: "brighterscript_diagnostics",
    description:
      "Get BrighterScript diagnostics (errors, warnings) for a file. Returns compile-time errors and warnings from the BrighterScript compiler.",
    inputSchema: {
      type: "object" as const,
      properties: {
        filePath: {
          type: "string",
          description: "Absolute path to a .bs or .brs file",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "brighterscript_hover",
    description:
      "Get type information and documentation for a symbol at a specific position in a BrighterScript file. Useful for understanding what type a variable or function has.",
    inputSchema: {
      type: "object" as const,
      properties: {
        filePath: {
          type: "string",
          description: "Absolute path to a .bs or .brs file",
        },
        line: {
          type: "number",
          description: "Line number (1-indexed)",
        },
        character: {
          type: "number",
          description: "Column number (1-indexed)",
        },
      },
      required: ["filePath", "line", "character"],
    },
  },
  {
    name: "brighterscript_definition",
    description:
      "Go to the definition of a symbol at a specific position in a BrighterScript file. Returns the file path and location where the symbol is defined.",
    inputSchema: {
      type: "object" as const,
      properties: {
        filePath: {
          type: "string",
          description: "Absolute path to a .bs or .brs file",
        },
        line: {
          type: "number",
          description: "Line number (1-indexed)",
        },
        character: {
          type: "number",
          description: "Column number (1-indexed)",
        },
      },
      required: ["filePath", "line", "character"],
    },
  },
];

export async function handleToolCall(
  lspClient: LspClient,
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  switch (toolName) {
    case "brighterscript_diagnostics": {
      const filePath = args.filePath as string;
      try {
        const diagnostics = await lspClient.getDiagnostics(filePath);
        return formatDiagnostics(diagnostics);
      } catch (err) {
        return `Error getting diagnostics: ${err}`;
      }
    }

    case "brighterscript_hover": {
      const filePath = args.filePath as string;
      // Convert from 1-indexed (user-facing) to 0-indexed (LSP)
      const line = (args.line as number) - 1;
      const character = (args.character as number) - 1;
      try {
        const hover = await lspClient.getHover(filePath, line, character);
        return formatHover(hover);
      } catch (err) {
        return `Error getting hover info: ${err}`;
      }
    }

    case "brighterscript_definition": {
      const filePath = args.filePath as string;
      // Convert from 1-indexed (user-facing) to 0-indexed (LSP)
      const line = (args.line as number) - 1;
      const character = (args.character as number) - 1;
      try {
        const definition = await lspClient.getDefinition(
          filePath,
          line,
          character
        );
        return formatDefinition(definition);
      } catch (err) {
        return `Error getting definition: ${err}`;
      }
    }

    default:
      return `Unknown tool: ${toolName}`;
  }
}
