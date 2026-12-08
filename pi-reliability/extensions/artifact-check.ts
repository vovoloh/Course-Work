import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-coding-agent";

const maxBytes = 64 * 1024;
const tokenPattern = /[\p{L}\p{N}_]+/gu;

function isWithin(root: string, target: string) {
  const path = relative(root, target);
  return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function compactJsonLines(lines: string[]) {
  return lines.length > 0 && lines.every((line) => {
    try {
      JSON.parse(line);
      return !/\s/u.test(line.replace(/"(?:[^"\\]|\\.)*"/gu, ""));
    } catch {
      return false;
    }
  });
}

export const checkArtifact = defineTool({
  name: "check_artifact",
  label: "Check a delivered file",
  description: "Check the actual workspace file against explicit task requirements. Provide only checks required by the user. This reads the file without running a script.",
  parameters: Type.Object({
    path: Type.String({ minLength: 1, maxLength: 1_024, description: "Delivered file in the workspace." }),
    generated: Type.Optional(Type.Boolean({ description: "Require evidence this output was written during the latest observed script replay." })),
    firstLine: Type.Optional(Type.String({ maxLength: 2_048 })),
    linePrefix: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    lineContains: Type.Optional(Type.String({
      minLength: 1, maxLength: 512, description: "Literal text that every line must contain.",
    })),
    requiredLinePrefixes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
      maxItems: 12, description: "Prefixes that must each appear at the start of a line.",
    })),
    lineCount: Type.Optional(Type.Integer({ minimum: 0, description: "Total lines including any header." })),
    expectedLines: Type.Optional(Type.Array(Type.String({ maxLength: 1_024 }), {
      maxItems: 32, description: "Exact expected lines in order, taken from the task or independently derived.",
    })),
    compactJsonl: Type.Optional(Type.Boolean()),
    requiredTokens: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
      maxItems: 12, description: "Standalone source tokens corresponding to required tools.",
    })),
    forbiddenTokens: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
      maxItems: 12, description: "Literal standalone source tokens forbidden by the original task.",
    })),
  }),
  async execute(_id, params, _signal, _update, ctx) {
    const failures: string[] = [];
    let modifiedAtMs: number | undefined;
    const tokenChecks = Boolean(params.requiredTokens?.length || params.forbiddenTokens?.length);
    const contentChecked = params.firstLine !== undefined || params.linePrefix !== undefined ||
      params.lineContains !== undefined || params.lineCount !== undefined ||
      params.expectedLines !== undefined ||
      Boolean(params.requiredLinePrefixes?.length || params.compactJsonl || tokenChecks);
    try {
      const root = await realpath(ctx.cwd);
      const candidate = resolve(root, params.path);
      if (!isWithin(root, candidate)) throw new Error("Use a file inside the workspace.");
      const file = await realpath(candidate);
      if (!isWithin(root, file)) throw new Error("The resolved file is outside the workspace.");
      const info = await stat(file);
      if (!info.isFile()) throw new Error("The path is not a regular file.");
      modifiedAtMs = info.mtimeMs;
      if (contentChecked) {
        if (info.size > maxBytes) throw new Error("Use a bounded parser for files larger than 64 KiB.");
        const handle = await open(file, "r");
        const buffer = Buffer.alloc(maxBytes + 1);
        try {
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          if (offset > maxBytes) throw new Error("Use a bounded parser for files larger than 64 KiB.");
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
          const lines = text === "" ? [] : text.replace(/\r?\n$/u, "").split(/\r?\n/u);
          if (params.firstLine !== undefined && lines[0] !== params.firstLine) failures.push("The first line differs from the specified first line.");
          if (params.linePrefix !== undefined) {
            const prefix = params.linePrefix;
            const index = lines.findIndex((line) => !line.startsWith(prefix));
            if (!lines.length) failures.push("The file contains no lines with the required prefix.");
            else if (index >= 0) failures.push(`Line ${index + 1} is missing the required prefix.`);
          }
          if (params.lineContains !== undefined) {
            const fragment = params.lineContains;
            const index = lines.findIndex((line) => !line.includes(fragment));
            if (!lines.length) failures.push("The file has no lines to check for the required text.");
            else if (index >= 0) failures.push(`Line ${index + 1} lacks the required literal text.`);
          }
          if (params.requiredLinePrefixes?.some((prefix) => !lines.some((line) => line.startsWith(prefix)))) {
            failures.push("One or more required line prefixes are missing.");
          }
          if (params.lineCount !== undefined && lines.length !== params.lineCount) {
            failures.push(`The file has ${lines.length} lines. The check expected ${params.lineCount}.`);
          }
          if (params.expectedLines !== undefined) {
            const expected = params.expectedLines;
            const index = expected.findIndex((line, position) => line !== lines[position]);
            if (index >= 0) failures.push(`Line ${index + 1} differs from the expected output.`);
            else if (lines.length !== expected.length) {
              failures.push(`The file has ${lines.length} lines. The check expected ${expected.length}.`);
            }
          }
          if (params.compactJsonl && !compactJsonLines(lines)) failures.push("The file contains invalid JSONL or whitespace outside a JSON string.");
          if (tokenChecks) {
            const tokens = new Set(text.match(tokenPattern) ?? []);
            const missing = params.requiredTokens?.filter((token) => !tokens.has(token)) ?? [];
            const present = params.forbiddenTokens?.filter((token) => tokens.has(token)) ?? [];
            if (missing.length) failures.push(`Required source tokens missing: ${missing.join(", ")}.`);
            if (present.length) failures.push(`Forbidden source tokens found: ${present.join(", ")}.`);
          }
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      const reason = (error as { code?: string }).code === "ENOENT" ? "The file is missing."
        : error instanceof Error && !("code" in error) ? error.message : "The file could not be checked.";
      failures.push(reason);
    }
    const status = failures.length ? "failed" : "passed";
    const summary = failures.length ? failures.join("\n")
      : contentChecked ? "All supplied local checks passed."
      : "Existence check passed. Supply a content property to check the file against its requirements.";
    return {
      content: [{ type: "text", text: summary }],
      details: { status, modifiedAtMs, contentChecked, tokenChecks },
    };
  },
});
