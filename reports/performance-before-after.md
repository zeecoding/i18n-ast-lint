# Performance Before / After Report — `i18n-ast-lint` (`v0.1.2`)

**Benchmark Date:** 2026-12-07  
**Machine & Runtime:** Node `v22.23.2` on Windows `win32 10.0.26300` (`x64`), `12th Gen Intel(R) Core(TM) i5-1245U` (12 logical cores), `15.83 GB` RAM.  
**Raw Data:** `reports/raw/synthetic-multi-run.json`, `reports/benchmark-results.json`.

---

## 1. Methodology

- Every synthetic measurement runs JIT warmup passes first, followed by **5 timed iterations** (3 iterations for the slow pre-optimization 500-key `pruneUnusedKeys` baseline), reporting **min, median, p95, max**, heap, and RSS.
- All synthetic benchmarks run against compiled production bundles (`packages/core/dist/index.mjs` and `packages/cli/dist/index.mjs`).
- Real-world OSS benchmarks execute `node dist/bin.mjs check ... --json` in isolated subprocesses side-by-side between published `i18n-ast-lint@0.1.2` (npm) and the local build on identical arguments.

---

## 2. Priority 0 Bottleneck Fix: `pruneUnusedKeys` (~700 KB JSON, 9,900 Keys)

**Fixture:** `720,863` bytes (`9,900` flattened keys across nested namespaces).  
**Before:** Re-parsed and ran `jsonc-parser` `modify()` + `applyEdits()` per key (`O(K * N)`).  
**After:** Parses AST once, cascades emptied containers upward, computes minimal non-overlapping text deletion ranges, splices in a single `O(N)` pass, and validates resulting JSON (`O(N)`).

| Keys Deleted | Before Median (ms) | Before Min / p95 (ms) | After Median (ms) | After Min / p95 (ms) | Speedup | Output Parity |
| ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| **10** | 1,286.85 | 905.81 / 1,344.67 | **246.12** | 228.34 / 380.82 | **5.23x** | Byte-for-byte identical (`720,350 B`) |
| **50** | 4,572.70 | 1,422.56 / 5,481.34 | **279.65** | 232.22 / 333.42 | **16.35x** | Byte-for-byte identical (`718,254 B`) |
| **100** | 2,809.88 | 2,773.38 / 2,850.71 | **233.29** | 148.23 / 238.54 | **12.04x** | Byte-for-byte identical (`715,645 B`) |
| **500** | 26,183.66 | 14,582.33 / 32,372.26 | **254.97** | 244.08 / 379.82 | **102.69x** | Byte-for-byte identical (`685,777 B`) |

- **Target `< 1s` for 500 keys:** Met with `3.9x` headroom (`254.97 ms` median, `379.82 ms` p95). Scaling is now `O(N)` flat across 10–500 deletions.

### Stabilization Pass Follow-Up: Removing Redundant Initial `parseTree()` (`flattenLocaleWithTree` AST Reuse)

Reusing the unmodified AST from `flattenLocaleWithTree()` inside `pruneUnusedKeys()` (while preserving the final post-edit `parseTree()` validation) further reduced latency on the exact same `720,863 B` (`9,900` keys) fixture with byte-for-byte identical outputs:

| Keys Deleted | Original `0.1.2` Median (ms) | Batch v1 (Double Parse) Median (ms) | Batch v2 (AST Reuse) Median (ms) | Batch v2 Min / p95 (ms) | Total Speedup vs `0.1.2` |
| ---: | ---: | ---: | ---: | ---: | :---: |
| **10** | 1,286.85 | 246.12 | **64.82** | 58.66 / 79.45 | **19.85x** |
| **50** | 4,572.70 | 279.65 | **54.83** | 48.29 / 56.10 | **83.40x** |
| **100** | 2,809.88 | 233.29 | **53.74** | 49.79 / 93.87 | **52.29x** |
| **500** | 26,183.66 | 254.97 | **72.21** | 64.07 / 85.50 | **362.60x** |

---

## 3. `--type-aware` Phase Profiling & Optimization (`packages/cli/src/type-resolver.ts`)

### Pre-Optimization Cold Baseline
Measured before adding `skipLibCheck: true` default, narrowed roots, and program-scoped `WeakMap` caches:
- **100 files**: `7,649.43 ms` (`122.23 MB` heap, `201.52 MB` RSS)
- **500 files**: `7,811.43 ms` (`139.22 MB` heap, `236.19 MB` RSS)

### Post-Optimization Multi-Run Benchmarks & 10-Phase Breakdown (5-Run Medians)

| Scenario | Variant | Median (ms) | p95 (ms) | `rootFileCount` | `programSourceFiles` | `typeQueryCount` | `cacheHits` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **100 files** | Narrow roots + `skipLibCheck` + `WeakMap` | **1,314.50** | 1,357.19 | 101 | 269 | 100 | 99 |
| **500 files** | Narrow roots + `skipLibCheck` + `WeakMap` | **1,821.14** | 1,966.67 | 501 | 669 | 500 | 499 |
| **Monorepo (100 `src` + 300 `other`)** | Full `tsconfig` roots | 1,544.09 | 1,606.24 | 401 | 569 | 100 | 99 |
| **Monorepo (100 `src` + 300 `other`)** | **Narrowed roots (`narrowRoots: true`)** | **1,143.75** | 1,266.54 | **101** | **269** | 100 | 99 |

#### Detailed Last-Run Phase Breakdown (ms)

| Phase | 100 Files (Narrow) | 500 Files (Narrow) | Monorepo 100+300 (Narrow) | Monorepo 100+300 (Full) |
| :--- | ---: | ---: | ---: | ---: |
| `tsconfigDiscoveryMs` | 0.09 | 0.17 | 0.10 | 0.11 |
| `tsconfigParseMs` | 4.68 | 8.35 | 8.90 | 7.06 |
| `projectReferencesMs` | 0.00 | 0.00 | 0.00 | 0.00 |
| `rootFileCollectionMs` | 0.13 | 0.59 | 0.16 | 0.18 |
| `createProgramMs` | **841.29** | **1,497.28** | **1,000.89** | **1,350.47** |
| `getTypeCheckerMs` | 125.92 | 134.70 | 134.37 | 132.02 |
| `typeQueryMs` | 13.53 | 12.63 | 5.36 | 8.92 |
| `astScanMs` | 20.67 | 36.28 | 8.54 | 13.98 |
| `localeAnalysisMs` | 3.19 | 9.76 | 2.40 | 2.41 |
| `totalMs` | 1,037.22 | 1,896.84 | 1,206.97 | 1,548.54 |

- **Primary bottleneck in `--type-aware`:** `ts.createProgram` (`81–83%` of total runtime) due to TypeScript loading `lib.*.d.ts` and parsing program files.
- **Optimization impact:** Monorepo root narrowing skips unrelated `tsconfig` files (`300` fewer files in the monorepo test, **25.9% faster**), `skipLibCheck: true` avoids `.d.ts` re-checking, and program-scoped `WeakMap` caches achieve a `99.0–99.8%` hit rate on shared union types (`12.63 ms` total across `500` type queries), with **zero diagnostic divergence**.

---

## 4. Synthetic Core Scale & Sync Benchmarks (5-Run Medians)

| Files | Keys | Scan Median (ms) | Flatten 2 Locales Median (ms) | Diff Median (ms) | Combined `scan+diff` Median (ms) | `scan+diff` p95 (ms) | Heap (MB) | RSS (MB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **100** | 300 | 27.15 | 3.27 | 7.53 | **34.68** | 46.19 | 37.19 | 97.72 |
| **500** | 1,500 | 70.16 | 10.73 | 33.58 | **100.05** | 120.61 | 49.39 | 117.38 |
| **1,000** | 3,000 | 473.36 | 59.05 | 217.65 | **695.22** | 745.97 | 76.12 | 160.60 |
| **5,000** | 15,000 | 2,392.93 | 474.10 | 1,327.42 | **3,856.50** | 4,367.49 | 172.34 | 342.57 |

- **`syncMissingKeys` (500 missing keys across 10 namespaces, `15,463 B` output):** median **200.37 ms** (`min 183.70 ms`, `p95 211.22 ms`).

---

## 5. Real-World OSS CLI Wall-Time Comparison (`check --json`)

| Repository | Files | Keys | Baseline `0.1.2` Wall (ms) | Local Build Wall (ms) | Speedup |
| :--- | ---: | ---: | ---: | ---: | :---: |
| `lukevella/rallly` (`apps/web`) | 844 | 2,088 | 14,633.95 | **11,100.13** | **24.1% faster** |
| `danny-avila/LibreChat` (`client`) | 1,563 | 4,781 | 28,921.64 | **21,978.76** | **24.0% faster** |
| `calcom/cal.com` (monorepo) | 2,129 | 2,991 | 31,801.57 | **24,712.52** | **22.3% faster** |
| `i18next/react-i18next` (`simple`) | 4 | 4 | 3,011.80 | 3,303.97 | Process startup bound (~3s) |
| `i18next/react-i18next` (`multi-ns`) | 7 | 7 | 3,236.26 | 3,540.25 | Process startup bound (~3s) |
| `amannn/next-intl` (`example-app-router`) | 20 | 20 | 3,383.37 | **3,343.01** | ~Parity |
| `amannn/next-intl` (`playground`) | 54 | 56 | 3,675.89 | 3,890.40 | ~Parity |
