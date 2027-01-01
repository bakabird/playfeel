# 游感 Playfeel

把一段游戏实录变成一份可以回看原片的体验报告。你可以读概述和短评，逐条检查玩家遇到的障碍，再把选中的问题连同截图分享给开发者或 Agent。

## 先打开游感

1. 安装 [Node.js 24](https://nodejs.org/en/download) 和随附的 npm。
2. [下载项目 ZIP](https://github.com/bakabird/playfeel/archive/refs/heads/main.zip) 并解压。在包含 `package.json` 的文件夹打开终端。
3. 运行下面这条命令。首次启动需要联网下载基础依赖。

```sh
npm start
```

保留终端窗口，打开 [http://127.0.0.1:4380](http://127.0.0.1:4380)。如果终端显示其他地址，请用终端里的地址。

**先点「查看评测示例」**。看到《灯塔快递》第一关的短评和体验问题，就说明网页启动成功。这份虚构示例随项目提供，无需录像、FFmpeg 或模型账号。

<details>
<summary>查看启动成功后的首页</summary>

![游感首页。顶部提供评测设置和评测示例，下方可选择录像及分析方案。](docs/images/home.png)

</details>

## 评测自己的游戏

下面的工具装在运行游感的电脑上。使用另一台设备打开网页时，无需重复安装。

### 1. 安装视频工具和模型客户端

| 系统 | 安装 FFmpeg | 安装 Oh My Pi（OMP） |
| --- | --- | --- |
| macOS · Homebrew | `brew install ffmpeg` | `brew install can1357/tap/omp` |
| Linux · Ubuntu | `sudo apt update && sudo apt install ffmpeg` | [官方 Linux 安装步骤](https://github.com/can1357/oh-my-pi#install) |
| Windows · PowerShell | `winget install Gyan.FFmpeg` | [官方 Windows 安装步骤](https://github.com/can1357/oh-my-pi#install) |

在新终端运行以下命令，按提示连接自己的模型提供方。选择支持**图片、文字和工具调用**的模型。账号凭据在 OMP 中配置。

```sh
omp setup
```

### 2. 在首页选择模型

1. 如果刚安装过工具，在原终端按 `Ctrl+C` 停止游感。重新打开终端，回到项目文件夹运行 `npm start`。
2. 在首页点 **评测设置**。确认「视频处理」显示 `FFmpeg · ffprobe`，OMP 显示可用的图文模型。
3. 选择模型和思考档位，点 **保存并返回**。下次启动会沿用这些设置。

### 3. 生成第一份报告

点 **选择视频**，建议先试一段 3～5 分钟的 MP4。保留 **速评 · 10 分钟**，等录像入库后点 **开始分析**。报告完成后，点击体验问题中的证据回看原片。也可以从「请求记录」重新打开报告。

- 支持 MP4、MOV、WebM，最长 2 小时。游感自动选择短录像或长录像流程。
- 速评适合先找具体问题。深评还会分析多个场景之间的联系。10 分钟和 60 分钟均为目标用时。
- 录像和报告默认保存在本机。评测会把所需画面和文字发给模型提供方，可能产生费用。请确认你有权处理这些内容。

## 遇到问题

| 现象 | 处理方法 |
| --- | --- |
| 终端找不到 npm | 重新打开终端，运行 `node -v` 和 `npm -v`。确认 Node.js 为 24 或更高版本 |
| PowerShell 提示不能运行 npm.ps1 | 在项目文件夹运行 `npm.cmd start` |
| 端口 4380 被占用 | 运行 `npm start -- --port 0`，打开终端显示的地址 |
| 依赖下载中断或版本不匹配 | 恢复网络后运行 `npm ci --omit=dev`，再运行 `npm start`。这会重建项目依赖 |
| 找不到视频工具 | 在启动游感的终端检查 `ffmpeg -version` 和 `ffprobe -version`，确认两者都能运行 |
| OMP 没有列出模型 | 运行 `omp --version` 和 `omp setup`，再点「重新检查」。也可[手动配置模型](docs/guide.md#连接模型) |

关闭服务按 `Ctrl+C`。下次在项目文件夹运行 `npm start` 即可。

## 更多用法

[使用手册](docs/guide.md) · [配置各档模型](docs/guide.md#评测模型) · [分享问题页](docs/guide.md#分享问题页) · [制作活动视频](docs/guide.md#活动视频) · [语音识别](docs/guide.md#可选能力) · [测试台与盲评](docs/guide.md#用终稿盲评选择模型和流程)

日常评测无需安装测试台。开发者首次使用测试台时，先运行 `npm ci --include=dev`，再运行 `npm run dev`。详见[开发与验证](docs/guide.md#验证安装和开发)。

Windows、Linux（Ubuntu）和 macOS 均通过[首次启动和 15 项核心测试](https://github.com/bakabird/playfeel/actions/runs/53095418149)。测试使用真实 FFmpeg 处理有声录像，使用模拟模型验证速评、双审和归档。可在 [GitHub Actions](https://github.com/bakabird/playfeel/actions/workflows/platform-smoke.yml) 查看最新结果。

## 许可证

游感采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)。第 2 条列明了授权范围之外的主体，包括 Anthropic 及其关联方。
