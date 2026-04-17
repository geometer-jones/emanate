import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const prod = process.argv[2] === "production";

// Copy sql.js WASM binaries to output directory
const wasmSrc = path.join(__dirname, "node_modules", "sql.js", "dist", "sql-wasm.wasm");
const wasmDest = path.join(__dirname, "sql-wasm.wasm");
fs.copyFileSync(wasmSrc, wasmDest);
const wasmBrowserSrc = path.join(__dirname, "node_modules", "sql.js", "dist", "sql-wasm-browser.wasm");
const wasmBrowserDest = path.join(__dirname, "sql-wasm-browser.wasm");
fs.copyFileSync(wasmBrowserSrc, wasmBrowserDest);

esbuild
	.build({
		entryPoints: ["src/main.ts"],
		bundle: true,
		external: [
			"obsidian",
			"electron",
			"@codemirror/autocomplete",
			"@codemirror/collab",
			"@codemirror/commands",
			"@codemirror/language",
			"@codemirror/lint",
			"@codemirror/search",
			"@codemirror/state",
			"@codemirror/view",
			"@lezer/common",
			"@lezer/highlight",
			"@lezer/lr",
			...builtins,
		],
		format: "cjs",
		target: "es2017",
		logLevel: "info",
		sourcemap: prod ? false : "inline",
		treeShaking: true,
		outfile: "main.js",
		minify: prod,
	})
	.catch(() => process.exit(1));
