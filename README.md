<div align="center">

# MobileTV

**在 Windows、macOS 和 Linux 上接收投屏、浏览影视、播放直播，也可以把当前视频投到电视。**

电脑独立点播 / 直播 · DLNA / 影视投屏 · 基础 AirPlay · 网页遥控 · 键盘操作

[![Release](https://img.shields.io/github/v/release/gemron/mobile-tv-screen?label=Release)](https://github.com/gemron/mobile-tv-screen/releases/latest)
[![CI](https://github.com/gemron/mobile-tv-screen/actions/workflows/ci.yml/badge.svg)](https://github.com/gemron/mobile-tv-screen/actions/workflows/ci.yml)
[![License: Research / Non-Commercial](https://img.shields.io/badge/License-Research%20%2F%20Non--Commercial-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Windows-10%20%2F%2011-0078d4)](https://github.com/gemron/mobile-tv-screen/releases/latest)

[下载安装包](https://github.com/gemron/mobile-tv-screen/releases/latest) · [使用指南](#快速开始) · [常见问题](#常见问题) · [参与开发](CONTRIBUTING.md) · [反馈问题](https://github.com/gemron/mobile-tv-screen/issues)

当前版本 **1.6.2**（2026-12-12）支持 Windows x64、macOS Intel 和 Apple Silicon，以及 Linux x64 和 ARM64。GitHub Actions 自动构建各平台发行包，npm 下载器会选择当前系统和架构对应的文件。[下载与更新说明](https://github.com/gemron/mobile-tv-screen/releases/tag/v1.6.2)

</div>

MobileTV 在电脑上接收手机视频 App 的投屏请求，也能导入自己的订阅配置，在电脑上浏览分类、搜索影片、选集播放和观看直播，无需手机代解析。前端资源随程序分发，Windows 发行包包含 Node.js 和 FFmpeg，普通用户无需配置开发环境。

1.3.0 扩展了 [XS 订阅兼容性](docs/XS_SOURCES.md)，支持逐站插件配置和镜像回退。天堂／苹果目前握手未通过，部分源站连接超时或受访问限制，接入处理器不等于所有影片都能播放。

> **用途声明：本软件仅供学习、研究和非商业技术测试使用，禁止商业售卖。** 不得将本项目自有软件或修改版用于付费下载、捆绑售卖或收费授权。使用媒体与账号应遵循相应权利人的授权；第三方组件及历史 MIT 代码按各自许可执行，详见 [LICENSE](LICENSE)。

> 本项目主要提供**媒体投屏**。基础 AirPlay 不等于苹果「屏幕镜像」；Miracast 入口调用 Windows 系统设置。具体边界见[协议兼容性](#协议兼容性)。

## 界面预览

### 电脑接收端

![MobileTV 电脑接收端](docs/images/desktop.png)

### 手机遥控端

<img src="docs/images/mobile.png" alt="MobileTV 手机遥控端" width="360" />

截图中的设备名称、地址和状态使用演示数据。

## 功能亮点

- **视频 App 投屏**：DLNA/UPnP 设备发现、播放、暂停、拖动进度和音量控制；提供影视类 App 的 HTTP 设备发现与投屏兼容接口。
- **电脑独立点播**：导入 TVBox 配置，浏览分类、搜索、分页、影片详情、切换线路、选集与自动连播；Node.js 实现通用采集接口及已适配插件，无需 Android、JVM 或模拟器。
- **我的片库**：紧凑顶部支持切换已保存的订阅；片源管理可添加、更新和命名最多 30 个地址。播放历史保留最近 200 条及剧集进度，影片和直播频道可收藏；重启后保留，续播重新解析媒体地址。
- **片单与全源搜索**：豆豆提供推荐、热播、筛选与榜单，点击推荐影片在弹窗中查找片源，关闭后保留推荐列表、滚动位置和焦点，方便接着选下一部。完整片名优先，支持拆分词和片源返回的演员资料匹配；公开网盘源参与搜索，结果逐步出现，可停止。手动搜索仍在片库页面展示。
- **选集与解析反馈**：详情和解析均显示加载动画，解析期间显示所选剧集、等待时间及取消按钮。快速换集忽略旧结果；关闭弹窗终止等待，超时后可重试本集或更换线路。
- **电脑独立直播**：导入 M3U、TXT、JSON 频道列表，频道编号、分组、搜索、收藏台、最近观看；播放中打开频道表，支持数字选台、上下台与多线路切换。
- **浏览器遥控**：扫描电脑界面二维码，使用手机推送媒体链接、上传视频/音频/图片、控制播放和切换显示方式。
- **实用播放器**：全屏、倍速、静音、旋转、适应/填充/拉伸、截图、浏览器支持时的画中画，以及实际解码分辨率、FPS、缓冲秒数显示。进度条用浅色标记已缓冲区间；设置面板点击外部自动收起。
- **连续的浏览与播放界面**：片源与搜索合并为连续工具栏，搜索范围明确，切换片源保留关键词；紧凑选集和键盘倍速菜单适配小窗口。赛事列表、详情显示源站提供的队标与队名，直播线路预检失败时可直接换线或刷新。
- **片头片尾**：播放设置中填写要跳过的片头、片尾秒数，勾选“自动跳过”并保存。同一剧集换集后沿用，在本机记忆；片尾有下一集且启用连播时进入下一集，否则暂停。直播不触发，手动回看片头不会重复跳转，填 0 可取消对应跳过。
- **桌面播放**：Electron 窗口使用内置 Chromium 播放视频，设置中可以查看呈现帧率、丢帧率和缓冲秒数。
- **键盘优先**：空格播放暂停、方向键快进快退和调节音量；输入框、原生控件和弹窗保留各自的键盘行为。
- **缓冲与恢复**：HLS 点播目标前向缓冲 60 秒、最多约 90 秒，配有 64 MiB 分片缓存；夸克原文件按实际分辨率自动调整 32～512 MiB 内存缓存，以小分段并发读取并向播放器连续供流。兼容封装另有 64 MiB 成品数据预读，分别显示三层缓冲。支持重复请求合并、短时网络重试和播放进度恢复。
- **音轨和字幕**：可选择内置音轨及文字字幕，AC-3／DTS 等音频可转换为 AAC 立体声并保留视频画质；支持片源字幕、Assrt／迅雷搜索、本地字幕和链接，兼容 SRT／VTT／ASS／SSA 与 ZIP，提供延迟和字号设置。优先使用本机／订阅 `assrt` Token，没有时使用免费搜索；图像字幕须明确启用兼容转码，见[使用说明](docs/SUBTITLES.md)。
- **视频广告过滤**：播放器设置中可开关过滤，读取订阅广告域名和 HLS 片段规则，也可补充自己的广告域名；不重编码，保留原画质。[使用与限制](docs/AD_FILTER.md)。
- **账号与验证**：提供网盘账号、站点接口和 Cookie 设置；使用独立 Edge 配置完成站点验证，正常浏览器的登录数据不会被读取。
- **B站专用投屏（实验）**：支持画质切换、弹幕、分集连播、DASH 音视频及本机官方网页登录。Android 9.19.0 真机已识别，桌面实测 1080P/720P 切换；4K 仍取决于平台实际授权和返回。见[支持范围](docs/BILIBILI_CAST.md)。
- **夸克原文件播放**：自己的网盘文件和已授权保存的分享优先播放“原文件（原画）”，保留预览画质备用；真实 Edge 已验证 1920×1080 出画面与拖动，以及 3840×1608 MKV 兼容封装播放。原文件按需读取，不将完整影片预先下载到本地。
- **夸克保存与清理**：官方要求先保存的文件会显示文件名和空间占用，确认后只保存所选一集；复用保存任务和文件。默认在播完／换集后、空间不足时清理本软件转存的临时剧集，可在账号管理调整或关闭；只按记录中的文件编号移入回收站，保护当前播放、正在保存及原有文件，不清空回收站。可用画质受账号和源文件限制。
- **登录状态检查**：区分账号资料已保存与会话验证通过，支持过期提示、阿里令牌刷新、所选网盘本机退出；[5.8.8 对照检查记录](docs/REFERENCE_5_8_8.md)。
- **本地体验**：浅色/深色主题、设备名称与网卡选择、连接诊断、内置测试视频、托盘运行、单实例启动。
- **可维护**：协议模拟测试、代理断连与缓存测试、真实 Edge 浏览器缓冲测试、Windows 成品验证脚本，以及安装版和便携版构建工具。

## 快速开始

### Windows 安装版

1. 打开 [Releases](https://github.com/gemron/mobile-tv-screen/releases/latest)，下载 `MobileTV-<版本>-Setup-x64.exe`。
2. 运行安装程序。默认安装到当前用户的 `%LOCALAPPDATA%\Programs\MobileTV`，无需管理员权限。
3. 从开始菜单启动 **MobileTV**，电脑会打开接收界面。
4. 让手机与电脑连接同一局域网；如 Windows 防火墙询问联网权限，允许在**专用网络**中通信。
5. 在视频 App **播放页**点 TV/投屏，选择电脑界面显示的设备名称。

安装程序支持简体中文和英文，可选桌面快捷方式。升级前先退出旧版托盘；卸载只移除程序，保留独立的用户数据目录。

### Windows 免安装版

下载同一 Release 中的 `MobileTV-<版本>-win-x64-<构建时间>.zip`，**完整解压**，双击 `MobileTV.exe`。

请完整解压 ZIP 后运行 MobileTV.exe。Electron 资源、接收服务与媒体工具随包分发，用户数据保存在用户目录，升级时沿用。

### macOS 和 Linux 桌面版

从正式发布页选择带有对应系统和架构的 `.tar.gz`。下表的后缀位于文件名末尾。

| 系统 | CPU | 文件名后缀 |
| --- | --- | --- |
| macOS | Intel | `mac-x64.tar.gz` |
| macOS | Apple Silicon | `mac-arm64.tar.gz` |
| Linux | Intel / AMD 64 位 | `linux-x64.tar.gz` |
| Linux | ARM64 | `linux-arm64.tar.gz` |

- macOS 解压后打开 `MobileTV.app`。发行包采用临时签名，首次运行可能需要在「系统设置 → 隐私与安全性」批准。若系统询问局域网访问，请允许 MobileTV 接收投屏。[Apple 的应用打开说明](https://support.apple.com/guide/mac-help/open-a-mac-app-from-an-unidentified-developer-mh40616/mac)
- Linux 解压后运行 `./MobileTV`。使用支持 Electron 沙盒的桌面环境，并安装 GTK、NSS、ALSA 等 Chromium 运行库。使用 Chromium SUID 沙盒时，请将解压目录放在路径不含空格的位置。
- 两个平台均随包提供 Node.js。音轨转换、内置字幕和测试视频使用系统的 `ffmpeg` 与 `ffprobe`。macOS 可用 `brew install ffmpeg`，Ubuntu 或 Debian 可用 `sudo apt install ffmpeg`。

### 使用国内 npm 镜像下载

在已安装 Node.js 24 的电脑上运行下列命令。下载器按当前系统和 CPU 选包，将文件保存在当前目录。Windows 默认下载离线安装包，加上 `--portable` 下载便携 ZIP。macOS 和 Linux 下载对应架构的压缩包。

```powershell
npm exec --yes --registry=https://registry.npmmirror.com --package=mobile-tv-screen@latest -- mobiletv
npm exec --yes --registry=https://registry.npmmirror.com --package=mobile-tv-screen@latest -- mobiletv --portable
```

下载器会校验完整文件的 SHA‑256。镜像刚发布尚未同步时，可以将命令的 registry 改为 `https://registry.npmjs.org`，或直接从 GitHub Releases 下载。

### 投到电视、盒子或另一台 MobileTV

1. 让电脑和接收设备连接同一局域网，在接收设备上开启 DLNA 接收。另一台电脑可直接打开 MobileTV。
2. 在电脑上播放片库视频、直播，或接收手机推送的视频。点击播放器右上角或手机「遥控」页的 **投到设备**，选择目标设备。找不到设备时，检查电脑「设备设置」中的连接网络，再点 **重新搜索**。
3. 投屏时请保持发送端电脑运行。电脑和手机均可暂停、继续、结束投屏。片库换集、直播换台会继续使用同一设备。收到新的手机推送时会切回电脑。
4. 点击电脑上的 **切回本机** 或手机上的 **切回电脑** 可继续观看。意外断开时，电脑会暂停并保留最近的播放位置。

投屏仅发送当前视频，屏幕共享和相机镜像不参与转发。视频编码、HLS 播放、进度跳转和音量控制取决于接收设备。直播和实时转封装的视频不支持远程跳转。

### 手机网页投屏

用手机浏览器扫描电脑界面的二维码，打开网页遥控端：

| 入口 | 用途 |
| --- | --- |
| 遥控 | 播放、暂停、进度、音量、显示选项、投到设备或切回电脑 |
| 链接 | 推送手机或网络上的可访问媒体 URL |
| 文件 | 上传手机本地视频、音频或图片并播放 |
| 镜像 | 浏览器支持且满足安全上下文要求时，使用 WebRTC 共享屏幕或摄像头 |

媒体链接需要指向可播放的资源；普通网页地址、需要网页登录的页面和受 DRM 保护的视频不保证可用。网络媒体仍需要正常的源站连接。

### 电脑独立看影视与直播

1. 在电脑顶部选择 **影视片库**，首次使用时粘贴自己的订阅地址，点击 **添加订阅**。
2. 选择站点、分类或搜索影片，打开详情，选择线路与剧集播放。
   勾选 **搜索全部片源** 可跨源搜索。点击豆豆片单中的影片可直接查找片源。网盘线路有验证提示时，可打开官方页面登录，再重新读取。
3. 播放时可选集、上下集和开启自动连播；按 **N / P** 切换下一集 / 上一集。
4. 选择 **直播**，选择直播源、分组或搜索频道。播放中可上下台、多线路换线，**N / P** 同样适用。

配置自动保存到本机用户数据目录，升级后保留。配置仓可在导入后选择子配置；单独的 M3U / TXT / JSON 频道列表也可直接导入。

**兼容范围：**通用 XML / JSON 采集接口、CatVod HTTP API（type 4），以及 Node.js 原生站点适配器。本轮对 49 个配置条目接入了 48 个处理器，其中包含提示条目、片单、账号型网盘和仍需验证的接口；**接入数不代表 48 个源均已实际播放成功**。AI剧的原生请求签名与加密媒体链路仍待移植。各源的实际验证结果、登录要求和失效情况见[逐项兼容清单](docs/SOURCE_COMPATIBILITY.md)。

程序和发行包不捆绑 Android JAR、DEX、ARM 原生插件，也不执行订阅里的任意脚本。部分加密接口按需读取用户订阅声明的插件容器中的数据常量，校验后在内存解析，不运行 Android 字节码。源站更新、账号权限、风控和失效频道仍可能导致线路不可用。详见[源格式、适配范围与开发接口](docs/CONTENT_SOURCES.md)。

### 过滤视频广告

播放视频时打开右下角 **设置 → 过滤视频广告**。默认开启；点击 **过滤规则** 可查看订阅规则数、过滤统计和补充广告域名。如果出现误删，可立即关闭并重新加载原播放列表。纯直播、特殊分段和已经压入画面的广告暂不自动裁剪；直接连接和 FFmpeg 兼容模式的限制见[过滤说明](docs/AD_FILTER.md)。

### 关闭与后台运行

关闭浏览器接收窗口后，托盘服务会继续运行。双击托盘图标可重新打开界面；右键托盘图标，选择 **退出 MobileTV**，可结束本程序启动的 Node.js 和 FFmpeg 后台进程。

如果启动时已经存在接收服务，启动器可能复用它。更新程序后仍显示旧行为时，请同时退出旧版后台或开发版服务，再启动新版。

## 协议兼容性

| 方式 | 支持范围 | 条件与限制 |
| --- | --- | --- |
| DLNA / UPnP | 接收投屏、搜索同一网段的播放设备、转发视频和控制播放 | 设备实现和媒体编码会影响兼容性 |
| 影视 / TVBox HTTP | HTTP 设备发现、扫码辅助发现、接收手机已解析媒体地址与播放控制 | 依赖发送端兼容相应接口；本机设备名可能附带「影视」后缀 |
| AirPlay | 传统 HTTP 视频、HLS、照片与基本进度控制 | **不支持**苹果屏幕镜像、RAOP 音频、FairPlay / DRM；目前主要通过协议模拟测试，尚未完成苹果真机兼容性验证 |
| WebCast | 网页媒体链接、文件上传、网页遥控 | 需要浏览器支持媒体编码，或使用 FFmpeg 转封装 |
| WebRTC | 屏幕/相机采集和局域网信令转发 | 属于实验功能；普通手机 HTTP 局域网页面通常不满足采集所需的 HTTPS 安全上下文，移动浏览器也可能不支持屏幕采集 |
| Miracast | 一键打开 Windows「投影到此电脑」设置 | 实际接收由 Windows 无线显示功能、网卡和系统组件提供，MobileTV 本身不实现 Miracast 协议栈 |

项目与腾讯视频、OK影视、Apple、Microsoft 等服务或品牌无隶属关系；App 名称仅用于兼容性说明。

## 画质、传输模式与缓冲

### 传输模式

| 模式 | 行为 | 建议 |
| --- | --- | --- |
| 智能代理（推荐） | 跨来源媒体通过电脑代理，HLS 子清单和分片地址同步重写 | 日常使用的默认模式，适合手机媒体服务未提供 CORS 的情况 |
| 极速直连 | 浏览器直接读取原始媒体地址 | 源站允许浏览器访问且兼容性良好时使用 |
| 强制防盗链代理 | 强制经过本机代理，按常见源站附带请求头 | 对部分来源有帮助，不保证绕过鉴权或所有防盗链机制 |
| FFmpeg 转封装 | 将输入整理为浏览器可播放的 fragmented MP4；默认复制视频码流，音频可转换为 AAC | 用于部分容器兼容问题；不是任意编码的万能解码方案 |

代理和视频码流复制不会提高源视频清晰度，也不会把低分辨率视频变成真实高清。播放器展示的分辨率来自视频解码结果。默认界面不会请求有损的视频重编码；源站提供多档 HLS 时，播放器仍可能根据网络条件选择档位。

MKV 自动采用 FFmpeg 兼容封装，直接复制视频码流，音频转换为 AAC，并保留影片总时长和续播位置。HEVC 视频仍需浏览器和显卡支持对应解码；缺少支持时会明确提示。真实 Edge 已验证 3840×1608 MKV 出画面并连续播放，其他设备的流畅度取决于网络和解码能力。

兼容封装保留 MP4 的音视频时间轴编辑信息，避免拖动后因视频关键帧预解码与音频裁剪起点不同而出现声音提前。合流 HEVC/EAC3 和音视频分离的 DASH 均有真实闪光／提示音对照测试。

桌面播放器使用随版本分发的 Chromium。HEVC 硬件解码取决于显卡、驱动、视频编码及系统支持。

### 缓存策略

- HLS 点播前向缓冲目标为 **60 秒**，低码率时最多约 **90 秒**，保留约 **30 秒**已播放数据便于回退。
- 直播使用较短的前向缓冲窗口，避免照搬点播缓存造成明显直播延迟。
- 接收端完整 HLS 分片缓存上限为 **64 MiB**，单分片最多 **16 MiB**，同时最多 4 个缓存填充任务；默认有效期最多 120 秒，并按源站缓存策略缩短或禁用复用。
- 同一分片的并发请求可共用一次下载；不完整或超限的数据不会进入缓存。直播资源、加密密钥、字节范围资源及要求不缓存的响应不会作为普通点播分片复用。
- 内存缓存与播放器缓冲是两层机制。64 MiB 不是整个程序的内存占用上限，浏览器、解码器和运行时还会使用内存。
- 普通 MP4 等媒体保持流式转发和 Range 拖动支持，不会为了缓存先下载整部影片。
- 夸克原文件按 **96 KiB** 分块，初始最多 **96 路**并行、前向预读约 **22.5 MiB**、缓存上限 **32 MiB**；取得实际解码分辨率后按下表自动扩展，并结合文件大小和时长估算码率。2K／4K 并发上限分别为 **192／384**，最多按需开启四条 HTTP/2 连接；先填一条连接，再扩展下一条。每条连接约 900 次请求后提前轮换，已有读取正常结束，不支持时回退 HTTP/1。对播放器保留连续的 HTTP Range 响应，将多个上游小分段按顺序拼接，未完成的分块也可即时供播放。原生播放的起播缓冲目标约 10 秒；兼容封装使用约 2 秒的浏览器缓冲，另有下述服务端成品预读。读取到元数据后最多额外等待 12 秒，已有解码画面但没有缓冲区间时直接起播。拖动优先并取消过时读取，已收齐、正在结束的分块保留入缓存；停止或换片恢复初始预算。缓存按临时地址和凭据上下文隔离，不写入磁盘，不改变视频清晰度。

| 实际分辨率档位 | 缓存容量上限 | 前向预读目标 | 前向预读字节范围 |
| --- | --- | --- | --- |
| 720p | 64 MiB | 约 90 秒 | 16～48 MiB |
| 1080p | 128 MiB | 约 120 秒 | 32～96 MiB |
| 2K | 256 MiB | 约 150 秒 | 64～192 MiB |
| 4K 及以上 | 512 MiB | 约 180 秒 | 96～384 MiB |

表中为分辨率对应的基础档位。开发版还会按影片平均码率和时间目标提高容量档位，最高 **512 MiB**，例如高码率 1080p 原盘也可使用更大缓存；并发随容量档位提高。时间目标为估算值，并为码率波动留出余量，受字节上限约束，不一定覆盖全部目标秒数。缓存按需填充，不预先分配最大容量；切换清晰度重置策略，旧会话的分辨率不会覆盖新会话。播放器设置中显示实际分辨率档位、高码率标记、用量和容量上限。这层服务端预读独立于浏览器显示的可播放缓冲秒数。

开发版满缓存时优先淘汰已播放历史及旧窗口，保护即将播放的连续分块，避免重复下载。短读、单次请求超过 12 秒及临时服务错误最多追加两次精确字节续传；失败的后台预读退避后再试，拖动或停止立即取消。Range 或 ETag 不一致会报错，避免把变化后的文件拼进当前流。

拖动进度条时只预览落点，松手后才提交跳转。命中播放器已缓冲区间时直接读取；兼容封装需要重新起流时，原文件已完成的字节缓存继续复用，包括容量内保留的回退位置。旧取流的最后一个读取者退出后立即取消未完成预读及等待中的读取，销毁旧封装缓存和 FFmpeg；其他窗口仍在使用的共享分块保留。换片或停止清空原文件缓存，普通拖动按容量淘汰旧窗口，不整库清空，也不把旧封装时间轴计入新位置。

开发版把非零跳转的容器头、尾索引探测与正常播放读取区分处理，探测不移动播放预读窗口，元数据占用仍计入同一容量上限。兼容封装已准备的秒数表示顺序播放储备；跳转超出浏览器内部缓冲时仍需重新初始化封装及解码，命中原文件缓存可省去媒体下载，不代表所有落点都能即时显示画面。

兼容封装另外预读最多 **64 MiB** 已完成封装的数据，直播只保留 **256 KiB**。FFmpeg 仍复制视频码流，约 1 秒输出一个片段，保留原有拖动音画同步处理。浏览器对流式 MP4 可能只显示约 2 秒可播放缓冲，此时服务端仍可提前准备数据；设置中将三层分开显示，不把总缓存冒充连续可播秒数。4K 的原文件与封装后缓存合计目标上限约 576 MiB，另有在途数据、解码器等开销，并非整个程序的内存上限。

本地 1.2.3 的“本机可播”合并播放器缓冲与当前请求已完成的 MP4 片段范围，按音视频时间的交集计算连续秒数；尚未收齐的片段、原文件缓存及拖动前的旧请求均不计入。原片容器探测提供完整时长，流式 MP4 已到达的时长不作为影片总时长或截短可播范围。进度条以浅灰标记播放器缓冲、灰绿色标记本机已完成预读，悬停可查看两者说明。它表示从当前播放位置继续播放的准备量，跳到其他位置仍可能需要重新取流。Chrome／Edge 测试中，浏览器内部约 2.3 秒时，本机已准备约 56 秒；实际时长随视频码率和下载速度变化。

同一 4K 原文件的真实播放对照中，原来的持续取流约 10 Mb/s；新版扩展连接后约 27～29 Mb/s，封装后备用数据达到约 64 MiB。独立 12 秒取流测试曾达到约 57 Mb/s，但这不代表播放全程的固定速度。实际速度随源站和网络变化；当前档位的预读窗口填足后会减少请求，带宽回落属于正常行为。网络统计同时计入尚未下载完整的分块，避免将部分供流误计为零。

测试曾在合成 HLS 视频提前缓冲约 56 秒后，模拟源站连续不可用 8 秒，观察到播放继续推进且没有新增 `waiting` 事件。这个结果验证短时断流缓冲行为，**不能保证所有网络、片源和设备都不会卡顿**；持续低于视频码率的带宽仍会耗尽缓冲。

## 键盘快捷键

| 按键 | 操作 |
| --- | --- |
| `Space` / `K` | 播放 / 暂停 |
| `←` / `→` | 快退 / 快进 10 秒 |
| `↑` / `↓` | 音量调整 5% |
| `M` | 静音 / 恢复声音 |
| `F` | 进入 / 退出全屏 |
| `S` | 打开字幕搜索与选择 |
| `?` | 打开快捷键帮助 |
| `Esc` | 关闭当前面板或按浏览器行为退出全屏 |

快捷键在文本输入框和选择框中不会接管输入；浏览器自身快捷键仍然有效。

## 配置、端口与数据

### 默认端口

| 端口 | 用途 |
| --- | --- |
| TCP `8080` | 电脑界面、手机遥控、HTTP API、WebSocket、媒体代理 |
| TCP `7000` | 基础 AirPlay HTTP 接收；绑定失败时会记录诊断信息 |
| TCP `9978` | 影视 / TVBox HTTP 设备发现与投屏 |
| UDP `1900` | DLNA / SSDP 局域网设备发现 |
| UDP `5353` | AirPlay mDNS / Bonjour 发现，由相关库使用 |

这些服务面向可信局域网。当前没有用户登录、设备配对或公网访问鉴权；请勿将端口直接映射到公网，详见 [SECURITY.md](SECURITY.md)。

### 用户数据

桌面版默认数据目录如下。

- Windows 使用 `%LOCALAPPDATA%\MobileTV\data`。
- macOS 使用 `~/Library/Application Support/MobileTV/data`。
- Linux 使用 `$XDG_CONFIG_HOME/MobileTV/data`，未设置 `XDG_CONFIG_HOME` 时使用 `~/.config/MobileTV/data`。

| 内容 | 保存方式 |
| --- | --- |
| `device-config.json` | 设备名称、UUID、MAC 标识；首次运行生成 |
| `uploads/` | 上传文件；每次上传完成后清理到最近 12 个文件，单文件上限 2 GiB |
| `sample-test.mp4` | 按需生成的本地诊断视频 |
| `logs/` | 桌面启动器的运行日志 |
| `electron/<端口>/` | Electron 窗口配置、网页存储及缓存 |
| `browser/`、`browser-chrome/` | 旧版播放窗口的配置。窗口内的本地偏好在 Electron 中单独保存 |
| 播放历史、状态和分片缓存 | 进程内存中保存，接收服务重启后清空 |

Electron 源码启动与同平台发行版共用上述用户目录。直接运行 Node 接收服务时默认使用项目下的 `data/`。两种方式都支持 `MOBILETV_DATA_DIR`。

### 环境变量和启动参数

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 源码服务的主 HTTP 端口 |
| `AIRPLAY_PORT` | `7000` | 基础 AirPlay 端口 |
| `TVBOX_PORT` | `9978` | 影视兼容端口 |
| `MOBILETV_DATA_DIR` | 见上文 | 配置、上传与日志数据目录 |
| `NO_OPEN=1` | 未设置 | 源码运行时不自动打开浏览器 |
| `DISABLE_DLNA=1` | 未设置 | 关闭本机 DLNA 接收服务的自动发现，仍可主动搜索其他播放设备 |
| `DISABLE_AIRPLAY=1` | 未设置 | 禁用基础 AirPlay 服务 |
| `DISABLE_TVBOX=1` | 未设置 | 禁用影视兼容服务 |
| `CAST_DIAGNOSTICS=1` | 未设置 | 输出影视请求诊断信息，排障后建议关闭 |

Windows 启动器参数：

```powershell
.\MobileTV.exe --port 8080
.\MobileTV.exe --no-window
.\MobileTV.exe --quit --port 8080
```

桌面程序优先使用 `--port`，其次使用 `PORT`，默认 8080。影视 App 的默认端口探测逻辑可能固定，修改 9978 前请确认发送端支持。

## 从源码运行

推荐使用 **Node.js 24 LTS** 和可通过 `PATH` 调用的 FFmpeg。Windows 桌面版支持 Windows 10 2004 及以上和 Windows 11 x64。macOS 与 Linux 构建支持 x64 和 ARM64。

```powershell
git clone https://github.com/gemron/mobile-tv-screen.git
cd mobile-tv-screen
npm ci
npm start
```

`npm start` 打开 Electron 窗口。仅运行接收服务时可使用 `npm run start:server`，或 `npm run dev` 监听服务代码更改。设置 `NO_OPEN=1` 可让独立服务在后台启动。

```powershell
$env:NO_OPEN = '1'
$env:MOBILETV_DATA_DIR = 'D:\MobileTV-data'
npm run start:server
```

## 构建与验证

### GitHub Actions 自动发布

提交一致的 `package.json` 和 `package-lock.json` 版本号，再推送对应的 `vX.Y.Z` 标签。Windows 任务构建并测试便携包和两种安装器，macOS 和 Linux 分别在 x64 和 ARM64 运行器上构建并测试。GitHub Release 和 npm 使用同一份构建产物。npm 先发布各平台分片，最后发布 `latest` 下载入口。可在 `docs/releases/vX.Y.Z.md` 编写发布说明。手动运行工作流用于验证构建，可选择只验证 macOS 和 Linux。

Windows 发布会复用同一工作流中已验证的 FFmpeg 产物。缓存键覆盖源码版本、编译脚本和 MSYS2 依赖版本。恢复后校验运行文件和许可证的 SHA-256，并确认 FFmpeg 和 FFprobe 都能启动。首次运行或校验失败时重新编译。可在默认分支手动运行发布工作流来准备缓存。

首次启用 npm 自动发布时，在 `mobile-tv-screen` 的 Trusted Publisher 设置中选择 GitHub Actions。所有者填 `gemron`，仓库填 `mobile-tv-screen`，工作流文件填 `build-release.yml`，勾选允许 `npm publish`。GitHub Actions 使用 OIDC 凭证。首次发布应在授权后的两天内完成。[npm Trusted Publishing 文档](https://docs.npmjs.com/trusted-publishers/)

npm 已发布的版本号不可复用。部分分片已发布时，在同一次 Actions 运行中选择 **Re-run failed jobs**，流程会校验已发布分片并继续使用原构建产物。

### Windows 发行构建

本仓库提供固定版本构建工具准备脚本，下载后验证 SHA-256。Inno Setup 以便携模式放在 `build/tools/` 中，不会添加系统安装项。

```powershell
npm ci
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/prepare-build-tools.ps1
npm test
npm run build:win
npm run build:installer
npm run test:release -- --zip
npm run test:installer
npm run test:installer -- --online
```

- `build:win`：使用当前 x64 Node.js、生产依赖和 FFmpeg 生成便携目录、ZIP、SHA-256 文件与 `dist/latest-release.json`。
- `build:installer` 生成离线安装包、在线安装器和 SHA-256 校验清单。在线安装器优先使用同目录的匹配离线包，单独运行时从对应版本的 GitHub 附件下载。可用 `/SOURCE=http://127.0.0.1:端口/文件名` 测试本地镜像，两种来源都必须通过内置 SHA-256 校验。
- `test:release`：使用已编译 EXE 验证启动、独立数据目录、离线资源、分片缓存、Range、FFmpeg、控制和退出；`--zip` 会先验证校验和并解压到含中文和空格的临时路径。
- `test:installer`：在临时目录静默安装、运行成品验证并卸载，不使用正常的用户数据目录。

如已自行安装工具，可以通过 `FFMPEG_PATH` 指定 `ffmpeg.exe`，通过 `ISCC_PATH` 指定 Inno Setup 7 的 `ISCC.exe`。FFmpeg 所在发行目录应包含相应 `LICENSE` 与 `README.txt`。

首次准备媒体工具时，脚本在项目的 `build/media-build` 中解压 MSYS2，并从 FFmpeg 8.1.2 源码编译 Windows x64 共享库。构建配方在 `scripts/build-ffmpeg.sh`，成品只携带两个命令行工具及其运行所需的 DLL。

### 测试命令

```powershell
npm test
npm run test:buffering
npm run test:library:browser
npm run test:workspace:browser
npm run test:mobile:browser
npm run test:output:browser
```

`npm test` 包含播放器路由、快捷键、故障恢复、代理断连、缓存边界、HTTP/2 复用与连接轮换、独立点播与直播、HTML 适配器、影视投屏兼容、DLNA 发现与双向控制、AirPlay 模拟和媒体 Range 测试。

运行上述浏览器测试需准备 Windows、Edge 和 FFmpeg。`test:workspace:browser` 和 `test:mobile:browser` 检查电脑与手机布局及常用操作。`test:library:browser` 和 `test:buffering` 检查订阅导入、搜索、播放及断流恢复。`test:output:browser` 在本机运行两个 MobileTV 实例，使用模拟设备列表和真实浏览器验证手机推送、HLS 播放、连播、换台及切回电脑，不会向附近的电视发送指令。

本地 4K 性能验收使用自己的短视频样本，并开启浏览器 GPU：

```powershell
npm run test:4k -- --file "D:\videos\sample-4k.mp4" --browser chrome
```

测试创建独立临时配置，不读取账号；连续测量 20 秒的实际分辨率、播放推进、缓冲中断和丢帧，丢帧超过 5% 则失败。可将 `--browser chrome` 改为 `--browser edge` 对照当前电脑的不同播放路径。

`npm test` 同时校验转封装音画同步：生成带 B 帧、长关键帧间隔的 HEVC/EAC3 样本，通过不规则闪光和提示音比较起播及非关键帧拖动后的真实时间差，也覆盖分离音视频。开发环境需提供 FFmpeg 和 FFprobe。`npm run test:sync -- --browser chrome` 还会创建独立 GPU 浏览器，通过 Canvas 与 Web Audio 检查实际呈现的同步。

协议模拟成功不代表已经覆盖所有品牌手机和商业视频 App。新客户端兼容问题欢迎附上经过脱敏的诊断信息反馈。

## 项目结构

```text
public/                 电脑接收界面、手机遥控页和播放器
src/
  server.js             HTTP / WebSocket 服务入口
  content/              Node.js 点播、直播、配置解码与站点适配
  protocols/            DLNA、基础 AirPlay、影视 HTTP 协议
  services/             播放状态、媒体代理、分片缓存
  utils/                网卡选择、设备标识、数据目录
  diagnostics/          可选诊断探针
desktop/                Electron 主窗口、托盘与接收服务生命周期
packaging/              Windows 图标和 Inno Setup 脚本
scripts/                构建工具准备、打包、成品与安装验证
tests/                  自动化测试与真实浏览器验证
docs/images/            README 演示截图
.github/workflows/      持续集成与发行构建
```

## 常见问题

<details>
<summary><strong>视频 App 搜不到设备，应该先检查什么？</strong></summary>

1. 手机与电脑连接同一路由器下可互访的网络，避免访客 Wi-Fi、AP 隔离或跨 VLAN。
2. 在电脑界面确认 DLNA / AirPlay / 影视状态，选择正确的实体网卡。
3. 从手机自带浏览器打开电脑显示的网页遥控地址。不同 App 的访问权限可能不同，浏览器成功并不代表所有 App 都已获得局域网权限。
4. 检查 Windows 专用网络防火墙放行情况，以及手机 App 的附近设备/本地网络授权。
5. 尝试视频**播放页**的 TV 按钮。首页设备同步入口可能搜索另一类设备。
6. Android 17 上使用支持相应本地网络权限的新版本 App；旧版 App 即使能够扫码，也可能无法发现设备。

</details>

<details>
<summary><strong>能搜索到设备，但点了以后没有画面？</strong></summary>

先查看电脑的连接诊断。如果已收到媒体地址，使用默认智能代理模式；需要登录、带短期签名、编码不兼容或 DRM 保护的片源可能无法直接播放。用设置中的本地测试视频区分接收端问题与源站问题，再尝试其他公开、可播放的媒体链接。

</details>

<details>
<summary><strong>Chrome 打不开局域网页面，但手机自带浏览器可以？</strong></summary>

检查 Chrome 的网站权限、局域网访问限制以及按 App 生效的联网设置。确认输入的是完整 `http://电脑IP:8080/`；不要将手机上的 `127.0.0.1` 当作电脑地址。也可以用自带浏览器完成网页遥控，然后分别排查视频 App 的网络权限。

</details>

<details>
<summary><strong>苹果控制中心「屏幕镜像」能用吗？</strong></summary>

当前不支持。项目实现的是传统 AirPlay 视频/照片 HTTP 接收，尚未实现苹果屏幕镜像、RAOP 或 FairPlay。文档中的 AirPlay 协议测试不代表镜像功能或苹果真机已经验证。

</details>

<details>
<summary><strong>为什么视频仍然会缓冲？缓存不是已经加大了吗？</strong></summary>

缓存需要提前下载数据。源站持续低速、手机代理服务停止、Wi-Fi 丢包、设备解码能力不足和视频码率过高仍然会影响播放。可观察播放器中的缓冲秒数、FPS 和丢帧信息；电脑使用网线或较稳定的 Wi-Fi，并选择稳定片源，通常比反复切换模式更有效。

</details>

<details>
<summary><strong>怎么升级、校验或卸载？</strong></summary>

在桌面版打开「设备设置 → 软件更新」，点击「检查更新」。发现适用于当前系统和架构的 GitHub 正式新版后，优先从国内 npm 镜像下载，校验 GitHub 发布的 SHA‑256。镜像文件缺失或校验失败会回退到 GitHub。确认后，Windows 安装版打开升级向导，其余发行包解压到用户数据目录的 `updates` 文件夹并启动新版。确认窗口会显示新版文件夹的位置。

也可以从托盘完全退出旧版，手动运行新的安装包或将便携版解压到新目录。用户配置与上传目录独立保存，卸载后如需清除，可在确认不再需要文件后自行删除数据目录。

Release 中提供 `SHA256SUMS.txt`，可核对下载附件：

```powershell
Get-FileHash .\MobileTV-1.1.0-Setup-x64.exe -Algorithm SHA256
```

安装程序暂未配置商业代码签名。请从本仓库正式 Release 获取文件并核对校验和。

</details>

## 贡献与许可证

欢迎通过 [Issue](https://github.com/gemron/mobile-tv-screen/issues) 报告兼容问题，或提交聚焦的 Pull Request。提交前请阅读 [贡献指南](CONTRIBUTING.md)。安全问题请遵循 [安全说明](SECURITY.md)，不要公开包含访问凭据的媒体 URL 或日志。

从 1.2.1 起，项目有权授权的自有代码采用[学习研究与非商业使用许可证](LICENSE)，源码公开，禁止商业售卖。由于限制商业用途，不将其称为 OSI 开源许可；参见 [OSI 开源定义](https://opensource.org/osd)。此前已按 [MIT](https://opensource.org/license/mit) 发布的版本与代码继续保留原授权，不能通过本次声明撤回；[历史 MIT 文本](docs/licenses/MIT-legacy.txt)。

发行包中的 Node.js、FFmpeg 和 npm 依赖遵循各自许可证，项目的非商业限制不适用于这些独立组件。FFmpeg 是单独运行的外部程序。详见 [第三方组件说明](THIRD_PARTY_NOTICES.md) 和发行包内的 `licenses/`、`THIRD-PARTY-NOTICES.txt`。

感谢 [Node.js](https://nodejs.org/)、[FFmpeg](https://ffmpeg.org/)、[hls.js](https://github.com/video-dev/hls.js)、[mpegts.js](https://github.com/xqq/mpegts.js)、[Express](https://expressjs.com/) 及其他开源依赖。
