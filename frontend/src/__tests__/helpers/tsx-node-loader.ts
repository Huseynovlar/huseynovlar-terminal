import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const SRC_ROOT = fileURLToPath(new URL("../../", import.meta.url));

// Resolve Vite/TS `@/*` aliases and transpile `.tsx` components for Node's native test runner.
registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = specifier;
    if (target.startsWith("@/")) {
      target = path.join(SRC_ROOT, target.slice(2));
    } else if ((target.startsWith("./") || target.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      target = path.resolve(parentDir, target);
    } else {
      return nextResolve(specifier, context);
    }

    const candidates = [
      target,
      `${target}.ts`,
      `${target}.tsx`,
      path.join(target, "index.ts"),
      path.join(target, "index.tsx"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, "utf8");
      const patched = raw.replaceAll(
        "import.meta.env",
        "({ VITE_API_BASE_URL: '/api/v1', MODE: 'test', DEV: false })",
      );
      const transpiled = ts.transpileModule(patched, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    const result = nextLoad(url, context);
    if (url.startsWith("file:") && url.endsWith(".ts") && result.source) {
      const text =
        typeof result.source === "string"
          ? result.source
          : new TextDecoder().decode(result.source as ArrayBuffer | ArrayBufferView);
      if (text.includes("import.meta.env")) {
        return {
          ...result,
          source: text.replaceAll(
            "import.meta.env",
            "({ VITE_API_BASE_URL: '/api/v1', MODE: 'test', DEV: false })",
          ),
        };
      }
    }
    return result;
  },
});
