import { cac } from "cac";
import { LocaleParseError } from "@locale-lint/core";
import { ConfigError } from "./config.js";
import {
  formatGithubReport,
  formatJsonReport,
  formatSarifReport,
  formatTerminalReport,
  type ReportFormat,
} from "./reporter.js";
import { runCheck, runFix, runSync } from "./index.js";
import { CLI_VERSION } from "./version.js";

interface CheckCliOptions {
  ci?: boolean;
  json?: boolean;
  format?: string;
  config?: string;
  locales?: string;
  src?: string | string[];
  base?: string;
  typeAware?: boolean;
  tsconfig?: string;
}

interface FixCliOptions {
  dryRun?: boolean;
  force?: boolean;
  backup?: boolean;
  maxDeletions?: number;
  json?: boolean;
  config?: string;
  locales?: string;
  src?: string | string[];
  base?: string;
  typeAware?: boolean;
  tsconfig?: string;
}

interface SyncCliOptions {
  dryRun?: boolean;
  placeholder?: string;
  copyBase?: boolean;
  json?: boolean;
  config?: string;
  locales?: string;
  src?: string | string[];
  base?: string;
  typeAware?: boolean;
  tsconfig?: string;
}

const VALID_FORMATS = new Set<ReportFormat>(["terminal", "json", "github", "sarif"]);

export async function runCli(argv = process.argv): Promise<number> {
  const cli = cac("i18n-ast-lint");

  let exitCode = 0;
  let actionPromise: Promise<void> | undefined;

  cli
    .command("check", "Analyze source files and locale JSON files for i18n issues")
    .option("--ci", "Disable ANSI colors and fail on warning-level diagnostics")
    .option("--json", "Output raw JSON report to stdout without ANSI colors or banners")
    .option("--format <type>", "Output format: terminal, json, github, or sarif")
    .option("--config <path>", "Path to i18n-ast-lint config file (.json, .mjs, .js)")
    .option("--locales <dir>", "Path to locales directory")
    .option("--src <dir>", "Path(s) to source directory (comma-separated)")
    .option("--base <locale>", "Base locale code (default: en)")
    .option("--type-aware", "Use full TypeScript TypeChecker to resolve imported unions & enums")
    .option("--tsconfig <path>", "Path to tsconfig.json (used with --type-aware)")
    .action((options: CheckCliOptions) => {
      actionPromise = (async () => {
        const requestedFormat = options.json
          ? "json"
          : (options.format ?? "terminal").toLowerCase();

        if (!VALID_FORMATS.has(requestedFormat as ReportFormat)) {
          throw new ConfigError(
            `Invalid --format "${options.format}". Expected one of: terminal, json, github, sarif.`
          );
        }

        const result = await runCheck(process.cwd(), {
          configPath: options.config,
          localesDir: options.locales,
          srcDir: options.src,
          baseLocale: options.base,
          typeAware: options.typeAware,
          tsconfigPath: options.tsconfig,
          ci: options.ci,
        });

        const fmt = requestedFormat as ReportFormat;
        if (fmt === "json") {
          process.stdout.write(`${formatJsonReport(result.report)}\n`);
        } else if (fmt === "github") {
          const out = formatGithubReport(result.report);
          if (out) process.stdout.write(`${out}\n`);
        } else if (fmt === "sarif") {
          process.stdout.write(`${formatSarifReport(result.report)}\n`);
        } else {
          process.stdout.write(
            `${formatTerminalReport(result.report, { ci: options.ci })}\n`
          );
        }

        exitCode = result.exitCode;
      })();
    });

  cli
    .command("fix", "Format-preserving removal of unused keys from locale JSON files")
    .option("--dry-run", "Preview unused keys that would be removed without writing files")
    .option("--force", "Prune unused keys even when safety guards trigger")
    .option("--backup", "Create .bak backups before modifying locale files")
    .option("--max-deletions <count>", "Maximum number of keys allowed to be pruned")
    .option("--json", "Output JSON summary of pruned keys and files")
    .option("--config <path>", "Path to i18n-ast-lint config file (.json, .mjs, .js)")
    .option("--locales <dir>", "Path to locales directory")
    .option("--src <dir>", "Path(s) to source directory (comma-separated)")
    .option("--base <locale>", "Base locale code (default: en)")
    .option("--type-aware", "Use full TypeScript TypeChecker to resolve imported unions & enums")
    .option("--tsconfig <path>", "Path to tsconfig.json (used with --type-aware)")
    .action((options: FixCliOptions) => {
      actionPromise = (async () => {
        let parsedMaxDeletions: number | undefined;
        if (options.maxDeletions !== undefined) {
          const num = Number(options.maxDeletions);
          if (!Number.isInteger(num) || num < 0) {
            throw new ConfigError(
              `Invalid --max-deletions "${options.maxDeletions}". Expected a non-negative integer.`
            );
          }
          parsedMaxDeletions = num;
        }

        const result = await runFix(process.cwd(), {
          configPath: options.config,
          localesDir: options.locales,
          srcDir: options.src,
          baseLocale: options.base,
          typeAware: options.typeAware,
          tsconfigPath: options.tsconfig,
          dryRun: options.dryRun,
          force: options.force,
          backup: options.backup,
          maxDeletions: parsedMaxDeletions,
        });

        if (
          result.blockedByUnresolved ||
          result.blockedByParseErrors ||
          result.blockedByThreshold
        ) {
          const unresolved = result.report.diagnostics.filter(
            (d) => d.type === "UNRESOLVED_KEY"
          );
          if (options.json) {
            process.stdout.write(
              `${JSON.stringify(
                {
                  blockedByUnresolved: result.blockedByUnresolved,
                  blockedByParseErrors: Boolean(result.blockedByParseErrors),
                  blockedByThreshold: Boolean(result.blockedByThreshold),
                  blockedReason: result.blockedReason,
                  unresolvedCalls: unresolved,
                  totalRemovedKeys: 0,
                  modifiedFiles: [],
                },
                null,
                2
              )}\n`
            );
          } else if (result.blockedByUnresolved) {
            process.stderr.write(
              `Aborted fix: found ${unresolved.length} unresolved dynamic translation call(s) that could not be statically analyzed:\n`
            );
            for (const u of unresolved) {
              const loc = u.location
                ? ` (${u.location.filePath}:${u.location.line}:${u.location.column})`
                : "";
              process.stderr.write(`  - t(${u.key})${loc}\n`);
            }
            process.stderr.write(
              `Pass --force to prune unused keys anyway, or use a template prefix like t(\`prefix.\${key}\`).\n`
            );
          } else {
            process.stderr.write(`Aborted fix: ${result.blockedReason}\n`);
          }
          exitCode = 1;
          return;
        }

        if (options.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                dryRun: Boolean(options.dryRun),
                blockedByUnresolved: false,
                blockedByParseErrors: false,
                blockedByThreshold: false,
                totalRemovedKeys: result.totalRemovedKeys,
                modifiedFiles: result.modifiedFiles.map((f) => ({
                  filePath: f.filePath,
                  locale: f.locale,
                  namespace: f.namespace,
                  removedKeys: f.removedKeys,
                  ...(f.backupPath ? { backupPath: f.backupPath } : {}),
                })),
              },
              null,
              2
            )}\n`
          );
        } else if (result.modifiedFiles.length === 0) {
          process.stdout.write("✓ No unused keys found to prune.\n");
        } else {
          const modeLabel = options.dryRun ? "[DRY RUN] Would prune" : "✓ Pruned";
          process.stdout.write(
            `${modeLabel} ${result.totalRemovedKeys} unused key(s) across ${result.modifiedFiles.length} locale file(s):\n`
          );
          for (const file of result.modifiedFiles) {
            process.stdout.write(
              `  - ${file.filePath} (${file.removedKeys.length} key(s): ${file.removedKeys.join(", ")})\n`
            );
            if (file.backupPath) {
              process.stdout.write(`    Backup saved: ${file.backupPath}\n`);
            }
          }
          if (!options.dryRun && !options.backup) {
            process.stdout.write(
              `Tip: review changes with "git diff" or restore with "git checkout -- ${result.config.localesDir}".\n`
            );
          }
        }

        exitCode = 0;
      })();
    });

  cli
    .command("sync", "Format-preserving scaffolding of missing keys across target locale files")
    .option("--dry-run", "Preview missing keys that would be added without writing files")
    .option("--placeholder <template>", "Placeholder text for added keys (supports {{value}})")
    .option("--copy-base", "Copy the base locale string verbatim instead of inserting an empty string")
    .option("--json", "Output JSON summary of synced keys and files")
    .option("--config <path>", "Path to i18n-ast-lint config file (.json, .mjs, .js)")
    .option("--locales <dir>", "Path to locales directory")
    .option("--src <dir>", "Path(s) to source directory (comma-separated)")
    .option("--base <locale>", "Base locale code (default: en)")
    .option("--type-aware", "Use full TypeScript TypeChecker to resolve imported unions & enums")
    .option("--tsconfig <path>", "Path to tsconfig.json (used with --type-aware)")
    .action((options: SyncCliOptions) => {
      actionPromise = (async () => {
        const result = await runSync(process.cwd(), {
          configPath: options.config,
          localesDir: options.locales,
          srcDir: options.src,
          baseLocale: options.base,
          typeAware: options.typeAware,
          tsconfigPath: options.tsconfig,
          dryRun: options.dryRun,
          placeholder: options.placeholder,
          copyBase: options.copyBase,
        });

        if (options.json) {
          process.stdout.write(
            `${JSON.stringify(
              {
                dryRun: Boolean(options.dryRun),
                baseLocale: result.baseLocale,
                totalAddedKeys: result.totalAddedKeys,
                modifiedFiles: result.modifiedFiles.map((f) => ({
                  filePath: f.filePath,
                  locale: f.locale,
                  namespace: f.namespace,
                  created: f.created,
                  addedKeys: f.addedKeys,
                })),
              },
              null,
              2
            )}\n`
          );
        } else if (result.modifiedFiles.length === 0) {
          process.stdout.write("✓ All target locales already contain every base key.\n");
        } else {
          const modeLabel = options.dryRun ? "[DRY RUN] Would sync" : "✓ Synced";
          process.stdout.write(
            `${modeLabel} ${result.totalAddedKeys} missing key(s) across ${result.modifiedFiles.length} locale file(s):\n`
          );
          for (const file of result.modifiedFiles) {
            const tag = file.created ? " [created]" : "";
            process.stdout.write(
              `  - ${file.filePath}${tag} (${file.addedKeys.length} key(s): ${file.addedKeys.join(", ")})\n`
            );
          }
        }

        exitCode = 0;
      })();
    });

  cli.help();
  cli.version(CLI_VERSION);

  try {
    cli.parse(argv, { run: false });

    if (!cli.matchedCommand) {
      if (!cli.options.help && !cli.options.version) {
        if (cli.args.length > 0) {
          throw new ConfigError(
            `Unknown command "${cli.args[0]}". Run "i18n-ast-lint --help" to see available commands.`
          );
        }
        // Default to running `check` if invoked with no subcommand
        const result = await runCheck(process.cwd());
        process.stdout.write(`${formatTerminalReport(result.report)}\n`);
        return result.exitCode;
      }
      return 0;
    }

    await cli.runMatchedCommand();
    if (actionPromise) {
      await actionPromise;
    }
    return exitCode;
  } catch (err) {
    if (err instanceof ConfigError || err instanceof LocaleParseError) {
      process.stderr.write(`Fatal Error: ${err.message}\n`);
      return 2;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal Error: ${msg}\n`);
    return 2;
  }
}

const code = await runCli(process.argv);
process.exit(code);
