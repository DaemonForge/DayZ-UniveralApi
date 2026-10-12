/**
 * ufctl globals commands (Commander-based)
 *
 * Supports:
 *   globals list                                  — list all global modules
 *   globals get <mod>                             — show a module's data
 *   globals set <mod> --file data.json            — replace data from JSON file
 *   globals set <mod> --content '{...}'           — replace data from inline JSON
 *   globals set-param <mod> <path> <value>        — set a single parameter
 *   globals transaction <mod> <path> <amount>     — atomic increment
 *   globals delete <mod>                          — remove a module's global
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { resolveBackend }           = require('../lib/backend');
const { getByPath }                = require('../lib/directGlobals');
const { ok, info, warn, die, table, c } = require('../lib/output');

// ──────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────

function getBackend(cmd) {
    const root = cmd.optsWithGlobals();
    return resolveBackend(root);
}

/** Parse a JSON string; throws a user-friendly error. */
function parseJSON(text, source) {
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new Error(`Invalid JSON${source ? ' from ' + source : ''}: ${err.message}`);
    }
}

/** Read a file, parse it as JSON, and return the parsed value. */
function readJSONFile(filePath) {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) throw new Error(`File not found: ${resolved}`);
    return parseJSON(fs.readFileSync(resolved, 'utf-8'), resolved);
}

const jsonType = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;

function parseBool(raw) {
    const lower = String(raw).toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
    throw new Error(`Cannot parse "${raw}" as boolean. Use true/false, 1/0, or yes/no.`);
}

function parseNumber(raw, integer) {
    if (!(integer ? /^-?\d+$/ : /^-?\d+(\.\d+)?$/).test(String(raw).trim())) {
        throw new Error(`Cannot parse "${raw}" as ${integer ? 'integer' : 'number'}.`);
    }
    return Number(raw);
}

function autoDetect(raw) {
    if (raw === 'true')  return true;
    if (raw === 'false') return false;
    if (raw === 'null')  return null;
    if (/^-?\d+$/.test(raw))        return parseInt(raw, 10);
    if (/^-?\d+\.\d+$/.test(raw))   return parseFloat(raw);
    try { return JSON.parse(raw); } catch { /* not JSON */ }
    return raw; // keep as string
}

/** Coerce the shell argument to the given JSON type. */
function coerceTo(type, raw) {
    switch (type) {
        case 'string':  return String(raw);
        case 'number':  return parseNumber(raw, false);
        case 'boolean': return parseBool(raw);
        default:        return parseJSON(raw, 'value'); // object / array
    }
}

/**
 * Turn the set-param argument into the value to store.
 *
 * An explicit flag (--int/--float/--string/--bool/--as-json) wins. Otherwise the stored
 * field's JSON type is preserved: the mod reads Globals into a strictly typed Enforce
 * DTO, so storing 2024 where "2024" lived fails the WHOLE document on every server
 * (UF_JSONERROR). A field that does not exist yet (or is null) is auto-detected as
 * before. Any type change throws unless opts.force.
 *
 * @param {string} raw        shell argument
 * @param {object} opts       commander options (int, float, string, bool, asJson, force)
 * @param {*}      existing   current stored value (undefined when absent)
 * @param {string} label      "<mod>.<path>" for messages
 */
function coerceValue(raw, opts, existing, label = 'field') {
    const want = (existing === undefined || existing === null) ? null : jsonType(existing);
    let value;
    if (opts.asJson)      value = parseJSON(raw, '--as-json value');
    else if (opts.bool)   value = parseBool(raw);
    else if (opts.int)    value = parseNumber(raw, true);
    else if (opts.float)  value = parseNumber(raw, false);
    else if (opts.string) value = String(raw);
    else if (want && !opts.force) {
        try { value = coerceTo(want, raw); }
        catch (err) { throw new Error(`${label} is stored as ${want}: ${err.message} Pass --force to change the type.`); }
    }
    else value = autoDetect(raw);

    if (want && !opts.force && jsonType(value) !== want) {
        throw new Error(
            `${label} is stored as ${want}; "${raw}" would store ${jsonType(value)}. ` +
            'A type change breaks the mod\'s typed Globals DTO; pass --force if that is intended.'
        );
    }
    return value;
}

// ──────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────

module.exports = function registerGlobalsCommands(program) {
    const globals = program
        .command('globals')
        .description('manage Global state documents');

    // ── list ─────────────────────────────────────────

    globals
        .command('list')
        .description('list all global modules')
        .action(async function () {
            const be = getBackend(this);
            try {
                const list = await be.globals.list();
                const root = this.optsWithGlobals();

                if (root.json) {
                    console.log(JSON.stringify(list, null, 2));
                    return;
                }

                if (!list || list.length === 0) {
                    info('No global documents found.');
                    return;
                }

                const rows = [['Mod', 'ID']];
                for (const g of list) {
                    rows.push([g.mod, g.id]);
                }
                table(rows);
                info(`${list.length} global(s)`);
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });

    // ── get ──────────────────────────────────────────

    globals
        .command('get <mod>')
        .description('show global data for a module')
        .action(async function (mod) {
            const be = getBackend(this);
            try {
                const doc = await be.globals.get(mod);
                const root = this.optsWithGlobals();

                if (!doc) {
                    if (root.json) { console.log('null'); return; }
                    die(`Global for module "${mod}" not found.`);
                }

                if (root.json) {
                    console.log(JSON.stringify(doc, null, 2));
                } else {
                    ok(`Module: ${c.bold(doc.mod)}`);
                    console.log(JSON.stringify(doc.data, null, 2));
                }
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });

    // ── set ──────────────────────────────────────────

    globals
        .command('set <mod>')
        .description('set / replace global data for a module')
        .option('--file <path>', 'path to a JSON file')
        .option('--content <json>', 'inline JSON string')
        .action(async function (mod) {
            const opts = this.opts();
            if (!opts.file && !opts.content) {
                die('Provide --file <path> or --content <json>.');
            }
            if (opts.file && opts.content) {
                die('Use --file or --content, not both.');
            }

            const be = getBackend(this);
            try {
                const data = opts.file
                    ? readJSONFile(opts.file)
                    : parseJSON(opts.content, '--content');

                if (data === null || (typeof data !== 'object')) {
                    die('Global data must be a JSON object or array.');
                }

                const success = await be.globals.set(mod, data);
                const root = this.optsWithGlobals();

                if (root.json) {
                    console.log(JSON.stringify({ mod, success }, null, 2));
                } else if (success) {
                    ok(`Global for "${mod}" saved.`);
                } else {
                    warn(`Global for "${mod}" may not have been saved.`);
                }
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });

    // ── set-param ────────────────────────────────────

    globals
        .command('set-param <mod> <path> <value>')
        .description('set a single parameter inside a module\'s global data (keeps the stored type)')
        .option('--int',    'coerce value to integer')
        .option('--float',  'coerce value to float')
        .option('--string', 'keep value as string')
        .option('--bool',   'coerce value to boolean')
        .option('--as-json','parse value as JSON')
        .option('--force',  'allow changing the stored field\'s type (breaks the mod\'s DTO unless it changed too)')
        .action(async function (mod, paramPath, rawValue) {
            const opts = this.opts();
            const root = this.optsWithGlobals();
            const be   = getBackend(this);
            try {
                // Read the current value first so the stored type can be preserved. The
                // backend answers undefined below when the module has no document.
                // ponytail: read-then-write race is fine for an operator CLI.
                const doc = await be.globals.get(mod);
                const existing = doc ? getByPath(doc.data, paramPath) : undefined;
                const value = coerceValue(rawValue, opts, existing, `${mod}.${paramPath}`);

                const result = await be.globals.setParam(mod, paramPath, value);

                if (result === undefined) {
                    if (root.json) { console.log(JSON.stringify({ mod, path: paramPath, result: null })); return; }
                    die(`Module "${mod}" has no global document; create it with "globals set" first.`);
                }

                if (root.json) {
                    console.log(JSON.stringify({ mod, path: paramPath, value: result }, null, 2));
                } else {
                    ok(`${mod}.${paramPath} = ${JSON.stringify(result)}`);
                }
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });

    // ── transaction ──────────────────────────────────

    globals
        .command('transaction <mod> <path> <amount>')
        .description('atomic increment on a numeric field')
        .action(async function (mod, paramPath, rawAmount) {
            const amount = parseFloat(rawAmount);
            if (isNaN(amount)) die(`"${rawAmount}" is not a valid number.`);

            const be = getBackend(this);
            try {
                const result = await be.globals.transaction(mod, paramPath, amount);
                const root   = this.optsWithGlobals();

                if (result === undefined) {
                    if (root.json) { console.log(JSON.stringify({ mod, path: paramPath, result: null })); return; }
                    die(`Module "${mod}" has no global document; create it with "globals set" first.`);
                }

                if (root.json) {
                    console.log(JSON.stringify({ mod, path: paramPath, value: result }, null, 2));
                } else {
                    ok(`${mod}.${paramPath} = ${result}`);
                }
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });

    // ── delete ───────────────────────────────────────

    globals
        .command('delete <mod>')
        .description('delete a module\'s global document')
        .action(async function (mod) {
            const be = getBackend(this);
            try {
                const removed = await be.globals.delete(mod);
                const root    = this.optsWithGlobals();

                if (root.json) {
                    console.log(JSON.stringify({ mod, deleted: removed }, null, 2));
                } else if (removed) {
                    ok(`Deleted global for "${mod}".`);
                } else {
                    warn(`No global document found for "${mod}".`);
                }
            } catch (err) {
                die(err.message);
            } finally {
                await be.close();
            }
        });
};

module.exports.coerceValue = coerceValue;
