import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const DEFAULT_OUT = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'scratch',
  'family-quota-guard-member-pack',
  'family-quota-guard-member.zip'
);

function resolveOutputPath(argv = process.argv) {
  for (const arg of argv) {
    if (arg.startsWith('--out=')) {
      const val = arg.slice('--out='.length).trim();
      if (val) return path.resolve(val);
    }
  }
  return DEFAULT_OUT;
}

function copyDirClean(src, dst) {
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => {
      const base = path.basename(p);
      return base !== '.DS_Store' && base !== 'Thumbs.db' && !base.endsWith('.tmp');
    },
  });
}

function buildInstallGuide() {
  return `# Family Quota Guard — 家庭成员安装说明

本安装包已内置运行所需的全部纯 JS 依赖，**无需执行 \`npm install\`**，也不包含任何母号密钥或服务端源码。

## 前置条件

- 已安装 **Antigravity**
- 已安装 **Node.js 18 或更高版本**（终端运行 \`node -v\` 可确认；未安装请前往 https://nodejs.org 下载 LTS 版本）

## 3 步快速安装

### 1. 解压本压缩包
将压缩包完整解压到任意临时文件夹（例如桌面）。

### 2. 运行对应系统的一键安装脚本
- **Windows**：双击运行 \`install-windows.bat\`
- **macOS / Linux**：在解压目录打开终端，执行：
  \`\`\`bash
  chmod +x install-macos-linux.sh
  ./install-macos-linux.sh
  \`\`\`

脚本会自动将插件安装到：
- Windows：\`%USERPROFILE%\\.gemini\\config\\plugins\\family-quota-guard\`
- macOS / Linux：\`~/.gemini/config/plugins/family-quota-guard\`

> 安装脚本不会覆盖您本地已有的插件数据目录（\`plugin_data\`），升级版本时也可直接重新运行。

### 3. 加入家庭组
1. 打开（或刷新/重启）**Antigravity**，打开 **Family Quota Guard** 面板（侧边栏 \`+\` 或左侧导航入口，也可以在对话里直接说「打开 Family Quota Guard 面板」）。
2. 选择 **「我是成员（加入家庭组）」**。
3. 填写您的显示名称，粘贴母号发给您的 **\`fqg1:...\` 加入令牌**，点击 **「加入家庭组并开启额度同步」** 即可完成！

## 常见问题

- **提示找不到 node**：安装 Node.js LTS 后重新打开终端或重启电脑，再双击安装脚本。
- **点击链接提示未找到插件**：重启一次 Antigravity 桌面端刷新插件列表即可。
- **更换或升级插件**：直接下载新版成员包重新运行安装脚本即可，原成员身份配置会自动保留。
`;
}

function buildWindowsInstaller() {
  const lines = [
    '@echo off',
    'setlocal EnableExtensions',
    'chcp 65001 >nul',
    '',
    'echo ======================================================',
    'echo   Family Quota Guard - Member Installer (Windows)',
    'echo ======================================================',
    'echo.',
    '',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '    echo [ERROR] 未检测到 Node.js，请先安装 Node.js 18+ LTS:',
    '    echo         https://nodejs.org/',
    '    echo.',
    '    pause',
    '    exit /b 1',
    ')',
    '',
    'for /f "delims=" %%v in (\'node -v\') do set "NODE_VER=%%v"',
    'echo [OK] 检测到 Node.js: %NODE_VER%',
    '',
    'set "SRC=%~dp0plugin"',
    'set "TARGET=%USERPROFILE%\\.gemini\\config\\plugins\\family-quota-guard"',
    '',
    'if not exist "%SRC%\\plugin.json" (',
    '    echo [ERROR] 未找到 plugin 目录，请先完整解压压缩包后再运行本脚本。',
    '    echo.',
    '    pause',
    '    exit /b 1',
    ')',
    '',
    'if not exist "%USERPROFILE%\\.gemini\\config\\plugins" (',
    '    mkdir "%USERPROFILE%\\.gemini\\config\\plugins"',
    ')',
    '',
    'echo [INFO] 正在安装插件到: %TARGET%',
    'robocopy "%SRC%" "%TARGET%" /MIR /NFL /NDL /NJH /NJS /NC /NS >nul',
    'set "RC=%ERRORLEVEL%"',
    'if %RC% GEQ 8 (',
    '    echo [ERROR] 复制文件失败 (robocopy exit code: %RC%)',
    '    echo.',
    '    pause',
    '    exit /b 1',
    ')',
    '',
    'if not exist "%TARGET%\\plugin.json" goto :verify_fail',
    'if not exist "%TARGET%\\hooks.json" goto :verify_fail',
    'if not exist "%TARGET%\\dist\\dashboard.html" goto :verify_fail',
    'if not exist "%TARGET%\\node_modules\\@modelcontextprotocol\\sdk" goto :verify_fail',
    '',
    'echo.',
    'echo [SUCCESS] 安装完成！',
    'echo.',
    'echo 接下来：',
    'echo   1. 打开（或刷新/重启）Antigravity',
    'echo   2. 打开 Family Quota Guard 面板',
    'echo   3. 选择「我是成员（加入家庭组）」，粘贴母号给您的 fqg1:... 令牌即可',
    'echo.',
    'pause',
    'exit /b 0',
    '',
    ':verify_fail',
    'echo [ERROR] 安装校验失败，目标目录缺少关键文件。',
    'echo.',
    'pause',
    'exit /b 1',
    '',
  ];
  return lines.join('\r\n');
}

function buildPosixInstaller() {
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'echo "======================================================"',
    'echo "  Family Quota Guard - Member Installer (macOS/Linux)"',
    'echo "======================================================"',
    'echo',
    '',
    'if ! command -v node >/dev/null 2>&1; then',
    '  echo "[ERROR] 未检测到 Node.js，请先安装 Node.js 18+ LTS: https://nodejs.org/"',
    '  exit 1',
    'fi',
    '',
    'echo "[OK] 检测到 Node.js: $(node -v)"',
    '',
    'SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'SRC="$SCRIPT_DIR/plugin"',
    'TARGET="$HOME/.gemini/config/plugins/family-quota-guard"',
    '',
    'if [ ! -f "$SRC/plugin.json" ]; then',
    '  echo "[ERROR] 未找到 plugin/plugin.json，请先完整解压压缩包后再运行本脚本。"',
    '  exit 1',
    'fi',
    '',
    'mkdir -p "$(dirname "$TARGET")"',
    'rm -rf "$TARGET"',
    'cp -R "$SRC" "$TARGET"',
    '',
    'for rel in plugin.json hooks.json dist/dashboard.html node_modules/@modelcontextprotocol/sdk; do',
    '  if [ ! -e "$TARGET/$rel" ]; then',
    '    echo "[ERROR] 安装校验失败，缺少: $TARGET/$rel"',
    '    exit 1',
    '  fi',
    'done',
    '',
    'echo',
    'echo "[SUCCESS] 安装完成！目录: $TARGET"',
    'echo',
    'echo "接下来："',
    'echo "  1. 打开（或刷新/重启）Antigravity"',
    'echo "  2. 打开 Family Quota Guard 面板"',
    'echo "  3. 选择「我是成员（加入家庭组）」，粘贴母号给您的 fqg1:... 令牌即可"',
    '',
  ];
  return lines.join('\n');
}

function createZip(sourceDir, outZip) {
  fs.mkdirSync(path.dirname(outZip), { recursive: true });
  if (fs.existsSync(outZip)) {
    fs.unlinkSync(outZip);
  }
  if (process.platform === 'win32') {
    const srcGlob = path.join(sourceDir, '*');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${srcGlob.replace(/'/g, "''")}' -DestinationPath '${outZip.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: 'inherit', windowsHide: true }
    );
  } else {
    execFileSync('zip', ['-rq', outZip, '.'], { cwd: sourceDir, stdio: 'inherit' });
  }
}

function main() {
  const outZip = resolveOutputPath();
  const dashboardHtml = path.join(PLUGIN_ROOT, 'dist', 'dashboard.html');
  if (!fs.existsSync(dashboardHtml)) {
    console.log('dist/dashboard.html missing, building UI first...');
    execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'scripts', 'build-ui.mjs')], {
      cwd: PLUGIN_ROOT,
      stdio: 'inherit',
    });
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'fqg-pack-'));
  const stageRoot = path.join(tmpBase, 'family-quota-guard-member');
  const stagePlugin = path.join(stageRoot, 'plugin');

  try {
    fs.mkdirSync(stagePlugin, { recursive: true });

    // Copy runtime files only (exclude cloudflare-worker, ui source, scripts, tests, secrets)
    for (const file of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md']) {
      fs.copyFileSync(path.join(PLUGIN_ROOT, file), path.join(stagePlugin, file));
    }
    for (const dir of ['assets', 'dist', 'hooks', 'rules', 'skills', 'src']) {
      copyDirClean(path.join(PLUGIN_ROOT, dir), path.join(stagePlugin, dir));
    }

    // Copy original package.json & package-lock.json so npm ci --omit=dev stays lockfile-synced
    const origPkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'package.json'), path.join(stagePlugin, 'package.json'));
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'package-lock.json'), path.join(stagePlugin, 'package-lock.json'));

    console.log('Installing production-only pure-JS dependencies in staging...');
    const npmCmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
    const npmArgs = process.platform === 'win32'
      ? ['/d', '/s', '/c', 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund']
      : ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
    execFileSync(npmCmd, npmArgs, {
      cwd: stagePlugin,
      stdio: 'inherit',
      windowsHide: true,
    });

    // Replace package.json with slim runtime-only manifest and drop package-lock.json
    const runtimePkg = {
      name: origPkg.name,
      version: origPkg.version,
      description: origPkg.description,
      type: origPkg.type,
      private: true,
      dependencies: origPkg.dependencies,
    };
    fs.writeFileSync(path.join(stagePlugin, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');
    fs.unlinkSync(path.join(stagePlugin, 'package-lock.json'));

    // Write installer helpers & guide at bundle root
    fs.writeFileSync(path.join(stageRoot, '安装说明.md'), buildInstallGuide(), 'utf8');
    fs.writeFileSync(path.join(stageRoot, 'install-windows.bat'), buildWindowsInstaller(), 'utf8');
    const posixPath = path.join(stageRoot, 'install-macos-linux.sh');
    fs.writeFileSync(posixPath, buildPosixInstaller(), 'utf8');
    try { fs.chmodSync(posixPath, 0o755); } catch {}

    console.log(`Creating archive: ${outZip}`);
    createZip(stageRoot, outZip);

    const bytes = fs.statSync(outZip).size;
    console.log(`Done! ${outZip} (${(bytes / (1024 * 1024)).toFixed(2)} MB)`);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

main();
