# 影栖 MediaNest

[English](README.md) | **简体中文**

> 自托管的家庭媒体库：本地磁盘、云盘挂载、在线点播、直播电视与音乐库，用一套网页界面统一浏览和播放。

**本项目全程由豆包工作台 AI 编程完成。** 这是一个可公开演示的净化版本，欢迎使用、测试和反馈问题。

[项目展示站与图文教程](https://yank8695.github.io/medianest-demo/) · [假数据演示](https://yank8695.github.io/medianest-demo/demo.html) · [在 Codespaces 运行完整版](https://codespaces.new/Yank8695/medianest-demo) · [界面截图](docs/screenshots)

![影栖 MediaNest 首页](docs/screenshots/home.png)

---

## 项目简介

影栖 MediaNest 是一套零第三方运行时依赖的媒体库服务端，使用 Node.js 内置模块与内置 SQLite 构建。它把一个或多个磁盘目录索引成电影、剧集、家庭视频、照片和音乐媒体库，再通过网页在电脑、手机、平板上浏览、刮削和播放。

项目定位是“自用、可控、可直接跑起来”的家庭媒体中心：

- 不需要 Docker、数据库服务或前端构建工具。
- 不移动、不删除你的原始媒体文件。
- 元数据、歌词、封面和播放进度都保存在本地 `data` / `cache` 目录。
- 支持 Windows、Linux、macOS，以及一个可选的 Android WebView 壳。

## 主要功能

- **多类型媒体库**：`movies`、`tvshows`、`music`、`homevideos`（照片和家庭视频共用）、`mixed`（自动识别）。
- **本地与云盘**：普通磁盘、CloudDrive2、WebDAV 挂载目录都可以按路径扫描。
- **影视刮削**：豆瓣、TMDB 等可配置元数据源；支持 NFO 读写、封面、演员和失败回退。
- **字幕**：外挂字幕识别、在线中文字幕搜索、本地字幕库、字号/颜色/描边/位置调节。
- **播放器**：直连优先，HEVC 等不能直连时自动转码；多音轨、字幕选择、倍速、断点续播。
- **网页手势**：单击画面中间播放/暂停，双击进入/退出全屏，长按右侧临时 1.5 倍速；电脑和移动端一致。
- **直播与在线影视**：IPTV m3u 源、EPG、频道收藏；TVBox 配置兼容导入、点播源测速与换源。
- **音乐库**：按专辑/歌手聚合，读取音频标签与封面；支持内嵌歌词、本地 LRC、网易云和 LRCLIB 歌词，外文歌词可补中文双语。
- **音乐播放**：网易云风格界面，黑胶封面、滚动歌词、播放队列、顺序/倒序/随机播放。
- **多用户**：账号登录、媒体库可见权限、独立收藏与观看进度。

## 演示版与隐私说明

这个仓库是**净化后的演示版本**，`demo/media` 中只有为 Codespaces 准备的**合成演示媒体**，不包含以下内容：

- 任何个人媒体文件、音乐文件或图片。
- 个人电脑的磁盘路径、局域网 IP、服务器账号或密码。
- 观看记录、收藏、播放进度、个人扫描数据库。
- 刮削缓存、歌词缓存、封面缓存、日志和真实直播源订阅数据。
- 任何 API Key、Cookie、访问令牌或代理凭据。

`demo/media` 里全部是虚构内容：虚构片名、抽象海报、合成家庭照片和静音示例片段，只用于让 Codespace 启动后五个媒体库都有内容。首次运行自己的媒体库时，请使用你自己的媒体目录，并在本地生成自己的 `data/config.json`。

> 请只在合法授权的范围内索引和播放媒体内容。刮削简介、海报、评分、直播和点播内容来自第三方站点，版权归原权利人所有。

## 快速开始

### 环境要求

- **Node.js 22.5 或更高版本**（需要内置 `node:sqlite`）。
- 可选：**FFmpeg / FFprobe**，用于转码、探测媒体信息和提取缩略图。
- 可选：现代浏览器（Chrome、Edge、Safari、Firefox）。

### 不安装也能看

- **静态假数据演示**：<https://yank8695.github.io/medianest-demo/demo.html>，可点五种媒体库、播放器、音乐和设置，不连数据库、不接真实源。
- **Codespaces 完整版**：<https://codespaces.new/Yank8695/medianest-demo>，启动真实 Node.js 应用、FFmpeg 和 `demo/media` 合成媒体库，端口 8099。

手动打开 Codespace 时，先运行 `bash .devcontainer/setup.sh`，再 `npm start`。

项目没有 npm 依赖，不需要 `npm install`。

### 1. 获取代码

```bash
git clone https://github.com/Yank8695/medianest-demo.git
cd medianest-demo
```

### 2. 创建本地配置

复制示例配置：

```bash
mkdir -p data
cp config.example.json data/config.json
```

Windows 命令提示符：

```bat
mkdir data
copy config.example.json data\config.json
```

然后编辑 `data/config.json`，把 `libraries` 里的路径改成你自己的媒体目录。最少可以只保留一个媒体库：

```json
{
  "id": "movies",
  "name": "电影",
  "type": "movies",
  "path": "D:/Media/Movies",
  "paths": ["D:/Media/Movies"],
  "kind": "local",
  "enabled": true,
  "scanOnStart": false
}
```

`type` 可选：`movies`、`tvshows`、`music`、`homevideos`（照片和家庭视频共用）、`mixed`（自动识别）；没有单独的 `photos` 类型。

### 3. 启动

```bash
npm start
```

或者：

```bash
node server/src/main.js
```

默认地址：

```text
http://127.0.0.1:8099
```

局域网设备访问：

```text
http://<这台电脑的局域网IP>:8099
```

### 4. 添加媒体库

打开网页后进入 **设置 → 媒体库 → 新建媒体库**，选择目录和类型，保存后执行扫描。也可以在 `data/config.json` 中预先写好媒体库，再启动服务。

### 5. 开启登录（可选）

默认配置不启用账号。若要给局域网多人使用，进入 **设置 → 用户与登录**，创建管理员账号并开启“需要登录”。不要在生产环境使用默认空密码。

## 配置说明

`data/config.json` 的常用字段：

| 字段 | 说明 |
| --- | --- |
| `serverName` | 网页标题和关于页显示的名称 |
| `port` | 监听端口，默认 `8099` |
| `bind` | 监听地址；`0.0.0.0` 允许局域网访问，`127.0.0.1` 仅本机 |
| `dataDir` | 数据库、歌词、字幕、用户等持久数据目录 |
| `cacheDir` | 图片、缩略图、转码临时文件等缓存目录 |
| `libraries` | 媒体库数组，每个库有 `id`、`name`、`type`、`path`、`paths` |
| `ffmpegPath` | `auto` 或 ffmpeg 可执行文件路径 |
| `auth.usersEnabled` | 是否要求账号登录 |
| `scrape.tmdbApiKey` | 可选，填写后才启用 TMDB |
| `network.proxy` | 可选，刮削或在线源需要代理时填写 |

完整默认值见 `server/src/config.js`。

## 目录结构

```text
medianest-demo/
├─ server/
│  ├─ src/                 # Node.js 服务端源码
│  └─ defaults/            # 点播/直播占位示例，不含真实源
├─ web/
│  ├─ js/                  # 原生 JavaScript 前端
│  ├─ css/                 # 主题与布局
│  ├─ assets/              # 图标
│  └─ vendor/              # hls.js / mpegts.js 播放内核
├─ android/                # 可选 Android WebView 壳
├─ docs/                   # GitHub Pages 教程与假数据 demo.html
├─ demo/media/             # Codespaces 用的合成演示媒体
├─ .devcontainer/          # Codespaces 完整应用启动配置
├─ config.example.json     # 配置示例，不含个人路径
├─ start.bat               # Windows 启动脚本
├─ start.sh                # Linux/macOS 启动脚本
└─ README.md / README.zh-CN.md
```

运行时生成的 `data/`、`cache/`、`logs/`、`runtime/` 不会提交到 Git。

## 技术栈

- Node.js 22+，仅使用内置模块。
- `node:sqlite` 本地索引库。
- 原生 JavaScript、HTML、CSS，无前端框架、无打包步骤。
- FFmpeg / FFprobe 转码与媒体探测。
- hls.js、mpegts.js 播放内核（已内置在 `web/vendor`）。
- 可选 Android WebView 壳。

## 参考与致谢

界面与功能设计参考了以下开源项目：

- [Jellyfin](https://github.com/jellyfin/jellyfin) — 媒体库组织、元数据字段、多用户权限。
- [Emby](https://github.com/MediaBrowser/Emby) — 界面结构、播放器设置和媒体库交互。
- [Amane](https://github.com/sqzw-x/amane) — 影片多源刮削、按番号聚合元数据、站点专用解析。
- [LibreTV](https://github.com/LibreSpark/LibreTV) — 在线点播源聚合与换源交互。
- [TVBoxOSC](https://github.com/o0HalfLife0o/TVBoxOSC) — TVBox 订阅配置兼容。
- [hls.js](https://github.com/video-dev/hls.js) — HLS 播放内核。
- [mpegts.js](https://github.com/xqq/mpegts.js) — FLV / TS 低延迟播放内核。

这些项目与影栖 MediaNest 没有隶属或担保关系。第三方播放器内核的许可证保留在 `web/vendor` 目录。

## 常见问题

**启动时报 `node:sqlite` 不存在？**  
请升级到 Node.js 22.5 或更高版本。

**页面能打开但没有媒体？**  
检查 `data/config.json` 里的路径是否存在、媒体库是否启用，然后在设置页手动扫描。

**视频不能播放或黑屏？**  
优先检查浏览器是否支持该编码；HEVC 等格式需要 FFmpeg 转码。确认 `ffmpegPath` 配置正确。

**刮削没有结果？**  
部分站点有地区限制或需要 Cookie/API Key。先在设置页测试源连通性，必要时配置代理或 TMDB Key。

**音乐没有歌词？**  
优先读取音频内嵌歌词和同目录 `.lrc`；没有时再尝试网易云/LRCLIB。在线接口可能限流，稍后可在歌曲右键菜单重新匹配。

## 参与测试

欢迎提交 Issue、测试反馈和改进建议。请勿在 Issue 中粘贴个人媒体路径、账号密码、API Key、Cookie 或未授权的影视内容。

如果这个项目对你有帮助，欢迎 Star、Fork 和分享测试结果。

## License

原始代码采用 MIT License，详见 [LICENSE](LICENSE)。第三方组件遵循其各自许可证。