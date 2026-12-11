//On the fly JSX to JS compiler used for dynamic components

const swc = require("@swc/core");
const fs = require("fs");
const path = require("path");

const CACHE = new Map();      //.jsx path -> { mtime, code } or { mtime, pending } while compiling

module.exports = {
  initialize: async function () {
    console.log("\n\x1b[32m%s\x1b[0m", "JSX Compiler Initialization Completed");
  },
  //Turns a .jsx into plain JavaScript and saves it as the .js next to it.
  //The result is kept in memory for as long as the .jsx is not changed, and requests that come while it is
  //being compiled wait for that one compile. opts.force compiles again.
  compileJSX: async function (filePath, opts = {}) {
    const newPath = filePath.replace(".jsx", ".js");

    let mtime;
    try {
      mtime = fs.statSync(filePath).mtimeMs;
    } catch (e) {
      throw new LogiksError("JSX file not found", 404, "INVALID_SOURCE_FILE");
    }

    const known = CACHE.get(filePath);
    if (!opts.force && known && known.mtime === mtime) {
      if (known.pending) return known.pending;
      if (!fs.existsSync(newPath)) save(newPath, known.code);       //the .js was deleted, bring it back
      return known.code;
    }

    log_info("compileJSX", filePath, newPath);

    const pending = (async () => {
      try {
        const jsx = fs.readFileSync(filePath, "utf8");
        const code = patchDefaultProps(stripImports(await compileJSX(jsx)));
        save(newPath, code);
        CACHE.set(filePath, { mtime, code });
        return code;
      } catch (e) {
        CACHE.delete(filePath);                                   //a broken file is tried again at the next request
        const reason = String(e.message).replace(/\x1b\[[0-9;]*m/g, "").trim().slice(0, 1500);
        log_error(`JSX compile failed for ${filePath}`, reason);
        throw new LogiksError(`JSX compile failed: ${reason}`, 422, "JSX_COMPILE_FAILED", { file: path.basename(filePath) });
      }
    })();

    CACHE.set(filePath, { mtime, pending });
    return pending;
  },
};

//Written to a temp file first, so a request never reads a half written .js
function save(file, code) {
  try {
    fs.writeFileSync(file + ".tmp", code, "utf8");
    fs.renameSync(file + ".tmp", file);
  } catch (e) {
    // log_error("Error saving JSX->JS File", e)
  }
}

function patchDefaultProps(code) {
  return code.replace(
    /function\s+(\w+)\s*\(\s*\{([\s\S]*?)\}\s*\)(?!\s*=\s*\{\})/,
    "function $1({$2} = {})"
  );
}

function stripImports(code) {
  return code.replace(/^import\s+.*?;$/gm, "");
}
async function compileJSX(jsxString) {
  const { code } = await swc.transform(jsxString, {
    jsc: {
      target: "es2020",
      parser: { syntax: "ecmascript", jsx: true },
      transform: {
        react: {
          runtime: "classic",
        },
      },
    },
    module: { type: "es6" },
  });

  return code;
}
