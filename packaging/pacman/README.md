# Pagekin pacman 打包

从源码构建 Arch Linux 的 `.pkg.tar.zst` 安装包。PKGBUILD 默认拉取上游 GitHub 仓库并固定到提交 `253036d`；本地构建可用环境变量 `PAGKIN_REPO_URL` 指向本地克隆以节省网络时间。

## 构建

```bash
cd packaging/pacman

# 从上游 GitHub 构建（通用）
makepkg -s

# 从本机已有克隆构建（更快；需先 git clone 并保留 .git）
PAGKIN_REPO_URL=file:///home/ylxc/Projects/Pagekin makepkg -s
```

网络较慢时可在调用前导出镜像变量，构建过程会继承：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

产物示例：`pagekin-1.5.5-1-x86_64.pkg.tar.zst`

## 安装 / 卸载

```bash
sudo pacman -U pagekin-1.5.5-1-x86_64.pkg.tar.zst
sudo pacman -Rns pagekin
```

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
