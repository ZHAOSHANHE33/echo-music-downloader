# EchoMusic 音乐下载器插件源

EchoMusic（旧版，Electron）在线插件源。在「插件管理」中添加以下 GitHub 插件源即可在线安装：

```text
https://github.com/ZHAOSHANHE33/echo-music-downloader
```

根目录的 [`echo-plugins.json`](echo-plugins.json) 是插件源索引，插件的名称、版本、作者、入口、能力和兼容性要求均以 [`echo-music-downloader/manifest.json`](echo-music-downloader/manifest.json) 为准。

## 包含的插件

| 插件 | 说明 |
|---|---|
| [音乐下载器](echo-music-downloader/) `echo-music-downloader` | 下载正在播放或选中的歌曲：按账号可选 128K / 320K MP3 或无损 FLAC，无权限自动降级，并附带同名 `.lrc` 歌词与封面。支持进度、暂停、续传、取消、重试与下载记录。 |

## 兼容性

- 需要 EchoMusic 旧版 `>=2.3.2-beta.10`（Electron / Vue 版），**不适用于 EchoMusicNext**。
- 使用宿主自带酷狗登录态、下载引擎与目录授权，请仅从本仓库安装并自行确认来源可信。
