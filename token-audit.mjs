#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline';

const TOXIC_THRESHOLD_BYTES = 250 * 1024; // 250 KiB
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.medusa',
  'dist',
  'build',
  '.next',
  '.serena',
]);

const HEAVY_PATHS_TO_IGNORE = [
  'node_modules',
  '.medusa',
  'dist',
  'build',
  '.next',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
];

const NO_COLOR =
  Boolean(process.env.NO_COLOR) ||
  process.argv.includes('--no-color') ||
  process.argv.includes('--json');

const ANSI = NO_COLOR
  ? {
      reset: '',
      bold: '',
      dim: '',
      red: '',
      green: '',
      yellow: '',
      blue: '',
      cyan: '',
      magenta: '',
      gray: '',
      white: '',
    }
  : {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      red: '\x1b[31m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      blue: '\x1b[34m',
      cyan: '\x1b[36m',
      magenta: '\x1b[35m',
      gray: '\x1b[90m',
      white: '\x1b[37m',
    };

function colorize(text, ...styles) {
  if (NO_COLOR || styles.length === 0) return text;
  return `${styles.join('')}${text}${ANSI.reset}`;
}

function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*m/g, '');
}

function visibleLength(str) {
  return stripAnsi(str).length;
}

function padEndVisible(str, width) {
  const len = visibleLength(str);
  if (len >= width) return str;
  return str + ' '.repeat(width - len);
}

function truncateVisible(str, maxWidth) {
  if (visibleLength(str) <= maxWidth) return str;
  const plain = stripAnsi(str);
  if (maxWidth <= 3) return plain.slice(0, maxWidth);
  return plain.slice(0, maxWidth - 3) + '...';
}

function wrapPlainText(text, maxWidth) {
  if (!text) return [''];
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      if (word.length <= maxWidth) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += maxWidth) {
          lines.push(word.slice(i, i + maxWidth));
        }
      }
    } else if (current.length + 1 + word.length <= maxWidth) {
      current += ' ' + word;
    } else {
      lines.push(current);
      if (word.length <= maxWidth) {
        current = word;
      } else {
        current = '';
        for (let i = 0; i < word.length; i += maxWidth) {
          const chunk = word.slice(i, i + maxWidth);
          if (chunk.length === maxWidth && i + maxWidth < word.length) {
            lines.push(chunk);
          } else {
            current = chunk;
          }
        }
      }
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

function formatNumber(n) {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  return {
    fix: args.has('--fix'),
    json: args.has('--json'),
    help: args.has('--help') || args.has('-h'),
  };
}

function printHelp() {
  console.log(`
Використання: node token-audit.mjs [опції]

Опції:
  --fix     Автоматично виправити конфігураційні проблеми без запитань
  --json    Вивести детальний звіт аудиту у форматі JSON
  --help    Показати цю довідку
`);
}

function getProjectName(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  try {
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && typeof pkg.name === 'string' && pkg.name.trim()) {
        return pkg.name.trim();
      }
    }
  } catch {
    // Fallback to directory name
  }
  return path.basename(projectRoot);
}

/**
 * Cross-platform command lookup using `where` (Windows) and `command -v` (Unix).
 */
function checkCommandInPath(cmd) {
  const isWin = process.platform === 'win32';
  const result = isWin
    ? spawnSync('where', [cmd], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : spawnSync('sh', ['-c', 'command -v "$1"', '--', cmd], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

  if (result.status === 0 && result.stdout) {
    const firstLine = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return { found: Boolean(firstLine), path: firstLine || null };
  }
  return { found: false, path: null };
}

/**
 * Strips TOML comments outside of single/double quoted strings.
 */
function stripTomlComments(content) {
  return content
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      let escaped = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (inDouble && ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '"' && !inSingle) {
          inDouble = !inDouble;
          continue;
        }
        if (ch === "'" && !inDouble) {
          inSingle = !inSingle;
          continue;
        }
        if (ch === '#' && !inSingle && !inDouble) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function extractTomlSection(cleanToml, serverName) {
  const lines = cleanToml.split('\n');
  const headerRegex = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:"${serverName}"|'${serverName}'|${serverName})\\s*\\]\\s*$`,
  );
  const anyTableRegex = /^\s*\[[^\]]+\]\s*$/;

  let inTarget = false;
  const bodyLines = [];
  for (const line of lines) {
    if (headerRegex.test(line)) {
      inTarget = true;
      continue;
    }
    if (inTarget && anyTableRegex.test(line)) {
      break;
    }
    if (inTarget) {
      bodyLines.push(line);
    }
  }
  return {
    exists: inTarget,
    body: bodyLines.join('\n'),
  };
}

function auditCodexConfig() {
  const codexDir = path.join(os.homedir(), '.codex');
  const configPath = path.join(codexDir, 'config.toml');

  let exists = false;
  let readable = false;
  let readError = null;
  let rawContent = '';

  try {
    if (fs.existsSync(configPath)) {
      exists = true;
      rawContent = fs.readFileSync(configPath, 'utf8');
      readable = true;
    }
  } catch (err) {
    readError = err.code || err.message;
  }

  const cleanContent = readable ? stripTomlComments(rawContent) : '';

  const context7Section = extractTomlSection(cleanContent, 'context7');
  const hasContext7Pkg = cleanContent.includes('@upstash/context7-mcp');
  const context7InSection = context7Section.body.includes('@upstash/context7-mcp');

  let context7Status = 'FAIL';
  let context7Score = 0;
  let context7Detail = 'Не налаштовано [mcp_servers.context7]';
  if (context7Section.exists && context7InSection) {
    context7Status = 'OK';
    context7Score = 10;
    context7Detail = 'Підключено (@upstash/context7-mcp)';
  } else if (context7Section.exists || hasContext7Pkg) {
    context7Status = 'WARN';
    context7Score = 5;
    context7Detail = context7Section.exists
      ? 'Секція є, але відсутній @upstash/context7-mcp'
      : 'Пакет згадано, але немає секції [mcp_servers.context7]';
  }

  const serenaSection = extractTomlSection(cleanContent, 'serena');
  const hasSerenaRepo = cleanContent.includes('oraios/serena');
  const serenaInSection = serenaSection.body.includes('oraios/serena');

  let serenaStatus = 'FAIL';
  let serenaScore = 0;
  let serenaDetail = 'Не налаштовано [mcp_servers.serena]';
  if (serenaSection.exists && serenaInSection) {
    serenaStatus = 'OK';
    serenaScore = 10;
    serenaDetail = 'Підключено (oraios/serena)';
  } else if (serenaSection.exists || hasSerenaRepo) {
    serenaStatus = 'WARN';
    serenaScore = 5;
    serenaDetail = serenaSection.exists
      ? 'Секція є, але відсутній oraios/serena'
      : 'Репозиторій згадано, але немає секції [mcp_servers.serena]';
  }

  const fileStatus = exists ? (readable ? 'OK' : 'WARN') : 'FAIL';
  const fileScore = exists ? (readable ? 5 : 2) : 0;
  const fileDetail = exists
    ? readable
      ? `Знайдено (${configPath})`
      : `Файл існує, але недоступний для читання (${readError})`
    : `Файл відсутній (${configPath})`;

  return {
    id: 'codex_config',
    title: '1. Глобальний конфіг Codex (~/.codex/config.toml)',
    maxScore: 25,
    score: fileScore + context7Score + serenaScore,
    configPath,
    codexDir,
    exists,
    readable,
    readError,
    context7Configured: context7Status === 'OK',
    serenaConfigured: serenaStatus === 'OK',
    checks: [
      {
        key: 'config_file',
        label: 'Файл config.toml',
        status: fileStatus,
        score: fileScore,
        maxScore: 5,
        detail: fileDetail,
      },
      {
        key: 'mcp_context7',
        label: 'MCP context7',
        status: context7Status,
        score: context7Score,
        maxScore: 10,
        detail: context7Detail,
      },
      {
        key: 'mcp_serena',
        label: 'MCP serena',
        status: serenaStatus,
        score: serenaScore,
        maxScore: 10,
        detail: serenaDetail,
      },
    ],
  };
}

function auditSystemTools() {
  const npx = checkCommandInPath('npx');
  const uvx = checkCommandInPath('uvx');
  const rtk = checkCommandInPath('rtk');

  const npxScore = npx.found ? 10 : 0;
  const uvxScore = uvx.found ? 10 : 0;
  const rtkScore = rtk.found ? 5 : 0;

  return {
    id: 'system_tools',
    title: '2. Системні утиліти у PATH',
    maxScore: 25,
    score: npxScore + uvxScore + rtkScore,
    tools: { npx, uvx, rtk },
    checks: [
      {
        key: 'npx',
        label: 'npx (для Context7)',
        status: npx.found ? 'OK' : 'FAIL',
        score: npxScore,
        maxScore: 10,
        detail: npx.found ? `Доступний (${npx.path})` : 'Не знайдено у PATH',
      },
      {
        key: 'uvx',
        label: 'uvx (для Serena)',
        status: uvx.found ? 'OK' : 'FAIL',
        score: uvxScore,
        maxScore: 10,
        detail: uvx.found ? `Доступний (${uvx.path})` : 'Не знайдено у PATH',
      },
      {
        key: 'rtk',
        label: 'rtk (Rust Token Killer)',
        status: rtk.found ? 'OK' : 'WARN',
        score: rtkScore,
        maxScore: 5,
        detail: rtk.found
          ? `Доступний (${rtk.path})`
          : 'Не встановлено (стиснення виводу CLI)',
      },
    ],
  };
}

function auditProjectRules(projectRoot) {
  const agentsPath = path.join(projectRoot, 'AGENTS.md');
  const serenaDir = path.join(projectRoot, '.serena');
  const gitignorePath = path.join(projectRoot, '.gitignore');

  let agentsExists = false;
  let agentsContent = '';
  try {
    if (fs.existsSync(agentsPath)) {
      agentsContent = fs.readFileSync(agentsPath, 'utf8');
      agentsExists = agentsContent.trim().length > 0;
    }
  } catch {
    agentsExists = false;
  }

  const lower = agentsContent.toLowerCase();
  const hasMedusaV2 = /medusa\s*v?2/i.test(agentsContent) && /medusa/i.test(agentsContent);
  const hasWorkflowsAndModules =
    lower.includes('workflow') && lower.includes('module');
  const hasV1Warning =
    lower.includes('v1') ||
    lower.includes('legacy') ||
    lower.includes('замість v1');

  const missingHeavyRules = HEAVY_PATHS_TO_IGNORE.filter(
    (item) => !lower.includes(item.toLowerCase()),
  );

  let stackRulesStatus = 'FAIL';
  let stackRulesScore = 0;
  let stackRulesDetail = 'AGENTS.md відсутній';

  if (agentsExists) {
    const stackOk = hasMedusaV2 && hasWorkflowsAndModules;
    const heavyOk = missingHeavyRules.length === 0;

    if (stackOk && heavyOk) {
      stackRulesStatus = 'OK';
      stackRulesScore = 10;
      stackRulesDetail =
        'Medusa v2 (Workflows/Modules) та ігнор важких папок/lock-файлів налаштовані';
    } else if (stackOk || heavyOk || hasWorkflowsAndModules || missingHeavyRules.length <= 4) {
      stackRulesStatus = 'WARN';
      stackRulesScore = (stackOk ? 5 : hasWorkflowsAndModules ? 2 : 0) + (heavyOk ? 5 : 2);
      const gaps = [];
      if (!stackOk) gaps.push('Medusa v2 Workflows/Modules');
      if (!heavyOk) gaps.push(`ігнор (${missingHeavyRules.slice(0, 3).join(', ')})`);
      stackRulesDetail = `Частково: додайте ${gaps.join(' та ')}`;
    } else {
      stackRulesStatus = 'FAIL';
      stackRulesScore = 0;
      stackRulesDetail =
        'Не прописано правила Medusa v2 та заборону важких файлів';
    }
  }

  let serenaExists = false;
  let serenaHasFiles = false;
  try {
    if (fs.existsSync(serenaDir) && fs.statSync(serenaDir).isDirectory()) {
      serenaExists = true;
      serenaHasFiles = fs.readdirSync(serenaDir).length > 0;
    }
  } catch {
    serenaExists = false;
  }

  const agentsFileScore = agentsExists ? 10 : 0;
  const serenaScore = serenaExists ? (serenaHasFiles ? 10 : 5) : 0;
  const serenaStatus = serenaExists ? (serenaHasFiles ? 'OK' : 'WARN') : 'FAIL';

  let ignoreExtras = [];
  for (const ignoreName of ['.gitignore', '.codexignore', '.cursorignore', '.aiignore']) {
    if (fs.existsSync(path.join(projectRoot, ignoreName))) {
      ignoreExtras.push(ignoreName);
    }
  }

  let gitignoreCoversHeavy = false;
  try {
    if (fs.existsSync(gitignorePath)) {
      const gi = fs.readFileSync(gitignorePath, 'utf8');
      gitignoreCoversHeavy = gi.includes('node_modules') && gi.includes('dist');
    }
  } catch {
    gitignoreCoversHeavy = false;
  }

  return {
    id: 'project_rules',
    title: '3. Локальні правила проєкту (AGENTS.md та індекс)',
    maxScore: 30,
    score: agentsFileScore + stackRulesScore + serenaScore,
    agentsPath,
    agentsExists,
    agentsContent,
    hasStackAndIgnoreRules: stackRulesStatus === 'OK',
    hasMedusaV2: hasMedusaV2 && hasWorkflowsAndModules && hasV1Warning,
    missingHeavyRules,
    serenaDir,
    serenaIndexed: serenaExists && serenaHasFiles,
    ignoreFiles: ignoreExtras,
    gitignoreCoversHeavy,
    checks: [
      {
        key: 'agents_md',
        label: 'Файл AGENTS.md',
        status: agentsExists ? 'OK' : 'FAIL',
        score: agentsFileScore,
        maxScore: 10,
        detail: agentsExists
          ? `Знайдено (${ignoreExtras.length ? `ignore: ${ignoreExtras.join(', ')}` : 'корінь проєкту'})`
          : 'Відсутній у корені проєкту',
      },
      {
        key: 'agents_rules',
        label: 'Правила стеку й ігнору',
        status: stackRulesStatus,
        score: stackRulesScore,
        maxScore: 10,
        detail: stackRulesDetail,
      },
      {
        key: 'serena_index',
        label: 'Індекс .serena',
        status: serenaStatus,
        score: serenaScore,
        maxScore: 10,
        detail: serenaExists
          ? serenaHasFiles
            ? 'Індекс .serena створено'
            : 'Папка .serena порожня (потрібна індексація)'
          : 'Індекс .serena не знайдено у корені',
      },
    ],
  };
}

function scanToxicFiles(projectRoot, agentsContent) {
  const toxicFiles = [];
  let scannedFilesCount = 0;
  const agentsLower = (agentsContent || '').toLowerCase();

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      scannedFilesCount += 1;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      if (stat.size > TOXIC_THRESHOLD_BYTES) {
        const relPath = path.relative(projectRoot, fullPath).split(path.sep).join('/');
        const estimatedTokens = Math.ceil(stat.size / 4);
        const excludedInAgents =
          agentsLower.includes(relPath.toLowerCase()) ||
          agentsLower.includes(entry.name.toLowerCase());

        toxicFiles.push({
          path: relPath,
          sizeBytes: stat.size,
          sizeFormatted: formatBytes(stat.size),
          estimatedTokens,
          excludedInAgents,
        });
      }
    }
  }

  walk(projectRoot);
  toxicFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);

  const totalToxicBytes = toxicFiles.reduce((acc, f) => acc + f.sizeBytes, 0);
  const totalToxicTokens = toxicFiles.reduce((acc, f) => acc + f.estimatedTokens, 0);
  const unexcluded = toxicFiles.filter((f) => !f.excludedInAgents);

  let status = 'OK';
  let score = 20;
  let detail = `Проскановано ${scannedFilesCount} файлів — токсичних (>250 KB) не знайдено`;

  if (toxicFiles.length > 0 && unexcluded.length === 0) {
    status = 'WARN';
    score = 10;
    detail = `Знайдено ${toxicFiles.length} файл(ів) >250 KB (~${formatNumber(totalToxicTokens)} токенів), але згадані в AGENTS.md`;
  } else if (unexcluded.length > 0) {
    status = 'FAIL';
    score = 0;
    detail = `Знайдено ${toxicFiles.length} файл(ів) >250 KB (~${formatNumber(totalToxicTokens)} токенів за 1 читання)`;
  }

  return {
    id: 'toxic_scanner',
    title: '4. Сканер «токсичних» файлів (> 250 KB)',
    maxScore: 20,
    score,
    scannedFilesCount,
    toxicFiles,
    unexcludedCount: unexcluded.length,
    totalToxicBytes,
    totalToxicTokens,
    checks: [
      {
        key: 'toxic_files',
        label: 'Файли > 250 KB',
        status,
        score,
        maxScore: 20,
        detail,
      },
    ],
  };
}

function getInstallCommands(platform) {
  if (platform === 'darwin') {
    return {
      node: 'brew install node',
      uv: 'brew install uv',
      rtk: 'brew install rtk-ai/tap/rtk',
    };
  }
  if (platform === 'win32') {
    return {
      node: 'winget install OpenJS.NodeJS.LTS',
      uv: 'winget install astral-sh.uv',
      rtk: 'winget install rtk-ai.rtk',
    };
  }
  return {
    node: 'curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt-get install -y nodejs',
    uv: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
    rtk: 'curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/master/install.sh | sh',
  };
}

function buildRecommendations(audit) {
  const recs = [];
  const cmds = getInstallCommands(audit.os.platform);
  const { codex, tools, rules, toxic } = audit.blocks;

  if (!tools.tools.npx.found) {
    recs.push({
      id: 'install_npx',
      title: 'Встановити Node.js / npx (для Context7 MCP)',
      command: cmds.node,
      savings: 'до ~40% економії токенів на пошуку актуальної документації',
      autoFixable: false,
    });
  }

  if (!tools.tools.uvx.found) {
    recs.push({
      id: 'install_uvx',
      title: 'Встановити uv / uvx (для Serena MCP)',
      command: cmds.uv,
      savings: '~50–70% економії токенів завдяки символьному читанню коду',
      autoFixable: false,
    });
  }

  if (!tools.tools.rtk.found) {
    recs.push({
      id: 'install_rtk',
      title: 'Встановити Rust Token Killer (rtk)',
      command: cmds.rtk,
      savings: '~60–90% стиснення виводу git, тестів і логів у терміналі',
      autoFixable: false,
    });
  }

  if (!codex.exists || !codex.context7Configured || !codex.serenaConfigured) {
    recs.push({
      id: 'fix_codex_config',
      title: 'Підключити MCP-сервери context7 та serena у ~/.codex/config.toml',
      command:
        'Автовиправлення: node token-audit.mjs --fix (або codex mcp add context7 / serena)',
      savings: '~45–65% зниження витрат контексту на навігацію та API-довідку',
      autoFixable: true,
    });
  }

  if (!rules.agentsExists || !rules.hasStackAndIgnoreRules) {
    recs.push({
      id: 'fix_agents_md',
      title: 'Створити / оновити AGENTS.md під стек Medusa v2 / React / Node.js',
      command: 'Автовиправлення: node token-audit.mjs --fix',
      savings: '~20–35% менше повторних промптів і захист від читання lock/build',
      autoFixable: true,
    });
  }

  if (!rules.serenaIndexed) {
    const cmd = tools.tools.uvx.found
      ? 'uvx --from git+https://github.com/oraios/serena serena project index'
      : `Спочатку встановіть uv (${cmds.uv}), потім: uvx --from git+https://github.com/oraios/serena serena project index`;
    recs.push({
      id: 'fix_serena_index',
      title: 'Проіндексувати кодову базу для Serena (.serena)',
      command: cmd,
      savings: '~30–50% економії токенів і прискорення пошуку символів',
      autoFixable: tools.tools.uvx.found,
    });
  }

  if (toxic.toxicFiles.length > 0) {
    const sample = toxic.toxicFiles
      .slice(0, 3)
      .map((f) => f.path)
      .join(', ');
    recs.push({
      id: 'handle_toxic_files',
      title: `Ізолювати важкі файли (${toxic.toxicFiles.length} шт.): ${sample}`,
      command:
        'Додати у AGENTS.md / .gitignore або розбити дампи; --fix додасть їх у AGENTS.md',
      savings: `~${formatNumber(toxic.totalToxicTokens)} токенів збережено за кожне уникнене читання`,
      autoFixable: toxic.unexcludedCount > 0,
    });
  }

  return recs;
}

function runAudit(projectRoot) {
  const codex = auditCodexConfig();
  const tools = auditSystemTools();
  const rules = auditProjectRules(projectRoot);
  const toxic = scanToxicFiles(projectRoot, rules.agentsContent);

  const totalScore = codex.score + tools.score + rules.score + toxic.score;
  const maxScore = codex.maxScore + tools.maxScore + rules.maxScore + toxic.maxScore;
  const percentage = Math.round((totalScore / maxScore) * 100);

  const audit = {
    projectName: getProjectName(projectRoot),
    projectRoot,
    timestamp: new Date().toISOString(),
    os: {
      platform: process.platform,
      arch: os.arch(),
      release: os.release(),
      nodeVersion: process.version,
    },
    score: percentage,
    rawScore: totalScore,
    maxScore,
    blocks: {
      codex,
      tools,
      rules,
      toxic,
    },
    recommendations: [],
  };

  audit.recommendations = buildRecommendations(audit);
  return audit;
}

function renderProgressBar(score, width = 20) {
  const clamped = Math.max(0, Math.min(100, score));
  const filled = Math.round((clamped / 100) * width);
  const empty = width - filled;
  const barColor =
    clamped >= 80 ? ANSI.green : clamped >= 50 ? ANSI.yellow : ANSI.red;
  return `[${colorize('█'.repeat(filled), barColor)}${colorize('░'.repeat(empty), ANSI.gray)}] ${colorize(`${clamped}%`, ANSI.bold, barColor)}`;
}

function formatBadge(status) {
  if (status === 'OK') return colorize('[OK]  ', ANSI.bold, ANSI.green);
  if (status === 'WARN') return colorize('[WARN]', ANSI.bold, ANSI.yellow);
  return colorize('[FAIL]', ANSI.bold, ANSI.red);
}

function renderBoxLine(text, innerWidth) {
  const clipped =
    visibleLength(text) > innerWidth
      ? truncateVisible(text, innerWidth)
      : text;
  return `${colorize('│', ANSI.cyan)} ${padEndVisible(clipped, innerWidth)} ${colorize('│', ANSI.cyan)}`;
}

function renderDashboard(audit) {
  const termCols = process.stdout.columns || 88;
  const totalWidth = Math.max(72, Math.min(100, termCols - 2));
  const innerWidth = totalWidth - 4;

  const topBorder = colorize(`┌${'─'.repeat(totalWidth - 2)}┐`, ANSI.cyan);
  const midBorder = colorize(`├${'─'.repeat(totalWidth - 2)}┤`, ANSI.cyan);
  const bottomBorder = colorize(`└${'─'.repeat(totalWidth - 2)}┘`, ANSI.cyan);

  const out = [];
  out.push('');
  out.push(topBorder);
  out.push(
    renderBoxLine(
      colorize('TOKEN AUDIT // ГОТОВНІСТЬ ПРОЄКТУ ДО ЕКОНОМІЇ ТОКЕНІВ', ANSI.bold, ANSI.white),
      innerWidth,
    ),
  );
  out.push(midBorder);

  const projectLine =
    `${colorize('Проєкт:', ANSI.bold)} ${audit.projectName} ` +
    colorize(`(${audit.projectRoot})`, ANSI.gray);
  const osLine =
    `${colorize('ОС / Runtime:', ANSI.bold)} ${audit.os.platform} (${audit.os.arch})  ` +
    `${colorize('Node:', ANSI.bold)} ${audit.os.nodeVersion}`;
  const scoreLine =
    `${colorize('Token Efficiency Score:', ANSI.bold)} ${renderProgressBar(audit.score, 20)} ` +
    colorize(`(${audit.rawScore}/${audit.maxScore} балів)`, ANSI.gray);

  out.push(renderBoxLine(projectLine, innerWidth));
  out.push(renderBoxLine(osLine, innerWidth));
  out.push(renderBoxLine(scoreLine, innerWidth));
  out.push(midBorder);

  const blocks = [
    audit.blocks.codex,
    audit.blocks.tools,
    audit.blocks.rules,
    audit.blocks.toxic,
  ];

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx];
    const blockRatio = `${block.score}/${block.maxScore}`;
    const blockColor =
      block.score === block.maxScore
        ? ANSI.green
        : block.score >= Math.ceil(block.maxScore / 2)
          ? ANSI.yellow
          : ANSI.red;

    const headerText = `${colorize(block.title, ANSI.bold, ANSI.white)}  ${colorize(`[${blockRatio}]`, ANSI.bold, blockColor)}`;
    out.push(renderBoxLine(headerText, innerWidth));

    for (const check of block.checks) {
      const badge = formatBadge(check.status);
      const label = padEndVisible(check.label, 24);
      const prefix = `  ${badge} ${colorize(label, ANSI.white)} `;
      const availDetailWidth = Math.max(16, innerWidth - visibleLength(prefix));
      const detail = truncateVisible(check.detail, availDetailWidth);
      out.push(renderBoxLine(`${prefix}${colorize(detail, ANSI.gray)}`, innerWidth));
    }

    if (block.id === 'toxic_scanner' && block.toxicFiles.length > 0) {
      out.push(
        renderBoxLine(
          colorize('  Виявлені важкі файли (> 250 KB):', ANSI.yellow),
          innerWidth,
        ),
      );
      for (const tf of block.toxicFiles.slice(0, 8)) {
        const tag = tf.excludedInAgents
          ? colorize('[excluded]', ANSI.yellow)
          : colorize('[exposed] ', ANSI.red);
        const stats = `${tf.sizeFormatted} (~${formatNumber(tf.estimatedTokens)} tok)`;
        const maxPathWidth = Math.max(20, innerWidth - stats.length - 18);
        const rel = truncateVisible(tf.path, maxPathWidth);
        out.push(
          renderBoxLine(
            `    ${tag} ${padEndVisible(rel, maxPathWidth)} ${colorize(stats, ANSI.cyan)}`,
            innerWidth,
          ),
        );
      }
      if (block.toxicFiles.length > 8) {
        out.push(
          renderBoxLine(
            colorize(`    ... та ще ${block.toxicFiles.length - 8} файл(ів)`, ANSI.gray),
            innerWidth,
          ),
        );
      }
    }

    if (bIdx < blocks.length - 1) {
      out.push(renderBoxLine('', innerWidth));
    }
  }

  out.push(midBorder);
  out.push(
    renderBoxLine(colorize('ЩО ЗРОБИТИ ДАЛІ (РЕКОМЕНДАЦІЇ)', ANSI.bold, ANSI.white), innerWidth),
  );

  if (audit.recommendations.length === 0) {
    out.push(
      renderBoxLine(
        colorize('  Усе налаштовано оптимально! Втрат токенів не виявлено.', ANSI.green),
        innerWidth,
      ),
    );
  } else {
    audit.recommendations.forEach((rec, index) => {
      const titleLines = wrapPlainText(`${index + 1}. ${rec.title}`, innerWidth - 2);
      for (const tl of titleLines) {
        out.push(renderBoxLine(`  ${colorize(tl, ANSI.bold, ANSI.white)}`, innerWidth));
      }
      const cmdLines = wrapPlainText(`Команда: ${rec.command}`, innerWidth - 5);
      for (const cl of cmdLines) {
        out.push(renderBoxLine(`     ${colorize(cl, ANSI.cyan)}`, innerWidth));
      }
      const saveLines = wrapPlainText(`Економія: ${rec.savings}`, innerWidth - 5);
      for (const sl of saveLines) {
        out.push(renderBoxLine(`     ${colorize(sl, ANSI.green)}`, innerWidth));
      }
    });
  }

  out.push(bottomBorder);
  out.push('');
  console.log(out.join('\n'));
}

function buildContext7TomlBlock() {
  return [
    '[mcp_servers.context7]',
    'command = "npx"',
    'args = ["-y", "@upstash/context7-mcp"]',
  ].join('\n');
}

function buildSerenaTomlBlock() {
  return [
    '[mcp_servers.serena]',
    'command = "uvx"',
    'args = ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server", "--context", "codex"]',
  ].join('\n');
}

function replaceOrAppendTomlSection(content, serverName, newBlock) {
  const lines = content.split(/\r?\n/);
  const headerRegex = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:"${serverName}"|'${serverName}'|${serverName})\\s*\\]\\s*$`,
  );
  const anyTableRegex = /^\s*\[[^\]]+\]\s*$/;

  const startIdx = lines.findIndex((line) => headerRegex.test(line));
  if (startIdx === -1) {
    const trimmed = content.trimEnd();
    return trimmed ? `${trimmed}\n\n${newBlock}\n` : `${newBlock}\n`;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (anyTableRegex.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  const merged = [...before, newBlock, ...after].join('\n').trimEnd();
  return `${merged}\n`;
}

function fixCodexConfig(audit) {
  const { configPath, codexDir, exists, context7Configured, serenaConfigured } =
    audit.blocks.codex;

  if (exists && context7Configured && serenaConfigured) {
    return {
      changed: false,
      message: '~/.codex/config.toml вже містить context7 та serena.',
    };
  }

  try {
    fs.mkdirSync(codexDir, { recursive: true });
    let content = '';
    if (exists) {
      content = fs.readFileSync(configPath, 'utf8');
      const backupPath = `${configPath}.bak`;
      fs.copyFileSync(configPath, backupPath);
    }

    if (!context7Configured) {
      content = replaceOrAppendTomlSection(
        content,
        'context7',
        buildContext7TomlBlock(),
      );
    }
    if (!serenaConfigured) {
      content = replaceOrAppendTomlSection(
        content,
        'serena',
        buildSerenaTomlBlock(),
      );
    }

    fs.writeFileSync(configPath, content, 'utf8');
    return {
      changed: true,
      message: exists
        ? `Оновлено ${configPath} (створено бекап ${configPath}.bak).`
        : `Створено ${configPath} із context7 та serena.`,
    };
  } catch (err) {
    return {
      changed: false,
      error: true,
      message: `Не вдалося оновити ${configPath}: ${err.message}`,
    };
  }
}

function buildAgentsMdContent(toxicFiles) {
  const toxicSection =
    toxicFiles.length > 0
      ? toxicFiles.map((f) => `- \`${f.path}\` (${f.sizeFormatted}, ~${formatNumber(f.estimatedTokens)} токенів)`).join('\n')
      : '- Великі згенеровані дампи, SQL, бандли або JSON > 250 KB (не читайте повністю — використовуйте `rg`/`head`).';

  return `# AGENTS.md — Правила економії токенів та архітектури

## 1. Заборона читання важких директорій і файлів (Token Guardrails)
НЕ читайте повністю та не включайте у контекст ці директорії й lock-файли:
- \`node_modules/\`
- \`.medusa/\`
- \`dist/\`
- \`build/\`
- \`.next/\`
- \`.serena/\`
- \`coverage/\`
- \`package-lock.json\`
- \`yarn.lock\`
- \`pnpm-lock.yaml\`

### Виявлені важкі файли (> 250 KB)
${toxicSection}

## 2. Інструменти замість повного читання файлів
- Для навігації по TypeScript/JavaScript символах спочатку використовуйте MCP **Serena** (\`find_symbol\`, \`get_symbols_overview\`), а не читання файлів цілком.
- Для актуальної документації Medusa v2, React та Node.js використовуйте MCP **Context7** замість вгадування API.
- Під час запуску тестів або git-команд надавайте перевагу стислому виводу (або \`rtk\`, якщо встановлено).

## 3. Стек проєкту: Node.js / TypeScript / Medusa v2 / React
- **Medusa v2 (замість v1)**:
  - Використовуйте **Medusa v2 Workflows** (\`createWorkflow\`, \`createStep\`, компенсації) та **Medusa v2 Modules** (\`MedusaService\`, \`Module\`, \`defineLink\`), а НЕ застарілі патерни Medusa v1 (legacy Services, Loaders, TypeORM Repositories).
  - API-маршрути розташовуйте у \`src/api/\` з типізованими \`MedusaRequest\` / \`MedusaResponse\` та middleware-валідацією через Zod.
  - Події обробляйте через асинхронні Subscribers у \`src/subscribers/\` і запускайте бізнес-логіку через Workflows.
- **TypeScript & React**:
  - Дотримуйтеся strict TypeScript без \`any\`; типізуйте DTO, відповіді API та пропси компонентів.
  - Розділяйте серверну та клієнтську логіку, уникайте зайвих ре-рендерів і дублювання стану.
`;
}

function fixAgentsMd(audit) {
  const { agentsPath, agentsExists, agentsContent, hasStackAndIgnoreRules } =
    audit.blocks.rules;
  const { toxicFiles, unexcludedCount } = audit.blocks.toxic;

  if (agentsExists && hasStackAndIgnoreRules && unexcludedCount === 0) {
    return {
      changed: false,
      message: 'AGENTS.md уже містить оптимальні правила стеку та ігнорування.',
    };
  }

  try {
    const generated = buildAgentsMdContent(toxicFiles);

    if (!agentsExists) {
      fs.writeFileSync(agentsPath, generated, 'utf8');
      return {
        changed: true,
        message: `Створено ${agentsPath}.`,
      };
    }

    fs.copyFileSync(agentsPath, `${agentsPath}.bak`);
    const marker = '<!-- token-audit:rules -->';
    const cleanExisting = agentsContent.split(marker)[0].trimEnd();
    const updated = `${cleanExisting}\n\n${marker}\n${generated}`;
    fs.writeFileSync(agentsPath, updated, 'utf8');
    return {
      changed: true,
      message: `Доповнено ${agentsPath} (створено бекап AGENTS.md.bak).`,
    };
  } catch (err) {
    return {
      changed: false,
      error: true,
      message: `Не вдалося оновити ${agentsPath}: ${err.message}`,
    };
  }
}

function fixSerenaIndex(audit) {
  if (audit.blocks.rules.serenaIndexed) {
    return {
      changed: false,
      message: 'Індекс .serena вже існує.',
    };
  }

  if (!audit.blocks.tools.tools.uvx.found) {
    return {
      changed: false,
      skipped: true,
      message: 'Пропущено індексацію Serena: утиліта uvx не знайдена у PATH.',
    };
  }

  console.log(
    colorize(
      '  Запуск: uvx --from git+https://github.com/oraios/serena serena project index ...',
      ANSI.cyan,
    ),
  );

  const res = spawnSync(
    'uvx',
    ['--from', 'git+https://github.com/oraios/serena', 'serena', 'project', 'index'],
    {
      cwd: audit.projectRoot,
      encoding: 'utf8',
      stdio: 'inherit',
    },
  );

  if (res.status === 0) {
    return {
      changed: true,
      message: 'Індексацію Serena (.serena) успішно завершено.',
    };
  }

  return {
    changed: false,
    error: true,
    message: `Індексація Serena завершилась із кодом ${res.status ?? 'unknown'}.`,
  };
}

function askQuestion(rl, query) {
  return new Promise((resolve) => {
    let settled = false;
    const onClose = () => {
      if (!settled) {
        settled = true;
        resolve('');
      }
    };
    rl.once('close', onClose);
    rl.question(query, (answer) => {
      rl.removeListener('close', onClose);
      if (!settled) {
        settled = true;
        resolve((answer || '').trim());
      }
    });
  });
}

function printFixResult(res) {
  if (res.error) {
    console.log(colorize(`  [FAIL] ${res.message}`, ANSI.red));
  } else if (res.skipped) {
    console.log(colorize(`  [WARN] ${res.message}`, ANSI.yellow));
  } else if (res.changed) {
    console.log(colorize(`  [OK]   ${res.message}`, ANSI.green));
  } else {
    console.log(colorize(`  [OK]   ${res.message}`, ANSI.gray));
  }
}

function applyAllFixes(audit) {
  console.log(colorize('\nЗапуск автоматичного виправлення...', ANSI.bold, ANSI.cyan));
  printFixResult(fixCodexConfig(audit));
  printFixResult(fixAgentsMd(audit));
  printFixResult(fixSerenaIndex(audit));
}

async function runInteractiveFix(audit) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const choice = await askQuestion(
      rl,
      colorize(
        'Бажаєте автоматично виправити конфігураційні проблеми? [1 - Усе автоматично / 2 - Покроково з підтвердженням / 0 - Вихід]: ',
        ANSI.bold,
        ANSI.yellow,
      ),
    );

    if (choice === '1') {
      applyAllFixes(audit);
      return true;
    }

    if (choice === '2') {
      const steps = [
        {
          prompt: '1/3 Оновити ~/.codex/config.toml (context7 + serena з бекапом)? [y/N]: ',
          run: () => fixCodexConfig(audit),
        },
        {
          prompt: '2/3 Створити/оновити AGENTS.md (Medusa v2 + заборона важких файлів)? [y/N]: ',
          run: () => fixAgentsMd(audit),
        },
        {
          prompt: '3/3 Запустити індексацію Serena (uvx ... serena project index)? [y/N]: ',
          run: () => fixSerenaIndex(audit),
        },
      ];

      let anyChanged = false;
      for (const step of steps) {
        const ans = await askQuestion(rl, colorize(step.prompt, ANSI.cyan));
        if (/^(y|yes|д|да|т|так|1)$/i.test(ans)) {
          const res = step.run();
          printFixResult(res);
          if (res.changed) anyChanged = true;
        } else {
          console.log(colorize('  Пропущено користувачем.', ANSI.gray));
        }
      }
      return anyChanged;
    }

    console.log(colorize('Вихід без змін.', ANSI.gray));
    return false;
  } finally {
    rl.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const projectRoot = process.cwd();
  let audit = runAudit(projectRoot);

  if (opts.fix) {
    if (!opts.json) {
      renderDashboard(audit);
    }
    const r1 = fixCodexConfig(audit);
    const r2 = fixAgentsMd(audit);
    const r3 = fixSerenaIndex(audit);

    if (!opts.json) {
      console.log(colorize('Результати автовиправлення (--fix):', ANSI.bold, ANSI.cyan));
      printFixResult(r1);
      printFixResult(r2);
      printFixResult(r3);
    }

    audit = runAudit(projectRoot);
    if (opts.json) {
      console.log(JSON.stringify(audit, null, 2));
    } else {
      console.log(colorize('\nОновлений результат після виправлення:', ANSI.bold));
      renderDashboard(audit);
    }
    return;
  }

  if (opts.json) {
    console.log(JSON.stringify(audit, null, 2));
    return;
  }

  renderDashboard(audit);

  const changed = await runInteractiveFix(audit);
  if (changed) {
    const updatedAudit = runAudit(projectRoot);
    console.log(colorize('\nОновлений результат після виправлення:', ANSI.bold));
    renderDashboard(updatedAudit);
  }
}

main().catch((err) => {
  console.error(`Помилка виконання token-audit: ${err.message}`);
  process.exit(1);
});
