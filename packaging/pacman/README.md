# Pagekin pacman 打包

从源码构建 Arch Linux 的 `.pkg.tar.zst` 安装包。默认固定到已审查的提交 `3b96010`；可用 `PAGKIN_REPO_URL` / `PAGKIN_REF` 覆盖为本地仓库或其他提交。

## 构建

```bash
cd packaging/pacman

# 从上游默认固定提交构建（通用）
makepkg -s

# 固定到某个提交（可复现构建）
PAGKIN_REF=commit=3b96010 makepkg -s

# 从本机已有克隆构建（更快；需先 git clone 并保留 .git）
PAGKIN_REPO_URL=git+file:///path/to/Pagekin PAGKIN_REF=commit=3b96010 makepkg -s
```

网络较慢时可在调用前导出镜像变量，构建过程会继承：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

产物示例：`pagekin-1.5.5-1-x86_64.pkg.tar.zst`。桌面文件列在 `source` 中；Git VCS 源在 `makepkg --source` 中仍只记录引用，离线/隔离构建请用 `makepkg --allsource`。

离线/隔离构建前提：`makepkg` 的 `build()` 会调用 `npx pnpm@11.11.0 install --frozen-lockfile`，因此仍需能获取 pnpm 11.11.0、npm 依赖与 Electron 二进制。源码包不包含 `node_modules` 或 Electron 运行时缓存；离线环境需预先填充 npm/npx 缓存（`~/.npm`，含 npx 下载的 `pnpm@11.11.0`）、pnpm store（`~/.local/share/pnpm/store`）和 Electron 缓存（`~/.cache/electron`、electron-builder binaries），或把 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` 指向可访问的镜像。也可把 PKGBUILD 里的 `npx --yes pnpm@11.11.0` 换成本机预装的 pnpm 11.11.0 命令（需版本一致）。

## 安装 / 卸载

```bash
sudo pacman -U pagekin-1.5.5-1-x86_64.pkg.tar.zst
sudo pacman -Rns pagekin
```

## 沙箱前提

包内 `chrome-sandbox` 以 `root:root 4755` 安装，作为 Chromium 的 setuid 沙箱回退：在没有非特权用户命名空间的主机上也能启动。该二进制随包信任，不要自行改成 0755。若宿主支持非特权用户命名空间，可在安装后去掉 setuid 位，Electron 会改用用户命名空间沙箱；两种方式都保持沙箱开启，不要通过 `--no-sandbox` 启动。

## 包内容

- `/usr/lib/pagekin/`：Electron 运行时与应用资源（含 `resources/app.asar`、原生模块）
- `/usr/bin/pagekin`：启动器
- `/usr/share/applications/pagekin.desktop`：桌面入口（WM_CLASS `ai-novel-writer`）
- `/usr/share/icons/hicolor/512x512/apps/pagekin.png`：应用图标
- `/usr/share/licenses/pagekin/LICENSE`：GPL-3.0 许可证

作品数据与设置仍由应用写到用户目录，包本身不携带任何用户数据。

## 说明

- 上游 `package.json` 固定 `pnpm@11.11.0`，PKGBUILD 通过 `npx --yes pnpm@11.11.0` 精确取用，避免新版 pnpm 因 `packageManager` 字段卡住。
- `build()` 调用 `electron-builder --linux dir`，产物是未压缩目录，适合打包；AppImage 另行生成，不进入本包。
- `options=('!strip' '!debug')` 防止 strip 破坏 Electron 二进制与原生模块。
