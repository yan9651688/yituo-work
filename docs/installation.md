# 安装易拓·Work 1.2.1

从 [GitHub 发布页](https://github.com/yan9651688/yituo-work/releases/tag/v1.2.1) 选择与你的系统相符的文件，再下载同一版本的 [SHA256SUMS.txt](https://github.com/yan9651688/yituo-work/releases/download/v1.2.1/SHA256SUMS.txt)。

| 系统 | 安装文件 | 如何打开 |
| --- | --- | --- |
| Apple 芯片，macOS 12 或更高 | [DMG](https://github.com/yan9651688/yituo-work/releases/download/v1.2.1/YituoWork-1.2.1-mac-arm64.dmg) | 打开磁盘映像，将「易拓·Work」拖入「应用程序」。 |
| 同上，使用压缩包 | [Mac ZIP](https://github.com/yan9651688/yituo-work/releases/download/v1.2.1/YituoWork-1.2.1-mac-arm64.zip) | 解压后把应用移入「应用程序」。 |
| Windows x64 | [EXE](https://github.com/yan9651688/yituo-work/releases/download/v1.2.1/YituoWork-1.2.1-win-x64.exe) | 核对文件后运行安装程序。 |

Mac 包使用本地临时签名，未经 Apple 公证。Windows 安装程序没有发布者签名。此版本没有提供 Intel Mac 安装包。`Work-1.2.1-architecture.zip` 是可离线浏览的架构图。

## 核对下载

在下载目录中算出文件的 SHA-256，与清单里**同名文件**的值逐位比较。哈希相同只能确认这次下载和清单记录的文件一致，不能代替发布者签名。

macOS 终端可逐个核对已下载的文件。

```sh
shasum -a 256 YituoWork-1.2.1-mac-arm64.dmg
```

Windows PowerShell 可这样查看。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\YituoWork-1.2.1-win-x64.exe
```

若校验不符，请停止安装并从发布页重新下载。系统拦截或来源存疑时，保留系统保护，先核对版本、下载地址和文件名。仍有问题可[反馈安装问题](https://github.com/yan9651688/yituo-work/issues)，附上系统版本、芯片类型、文件名和已去掉个人信息的错误提示。请勿附上密钥或工作区内容。

## 升级已有版本

先保存工作，等命令结束再退出旧版。保留上一个可用版本的安装包和本机数据备份。安装后先核对已有会话、模型连接和审批偏好，再继续任务。若手动选择的连接已移除，在模型菜单重新选择。

本次在隔离的 macOS 目录中分别从 1.1.0 和 1.2.0 升级并重启。Windows 只核验了安装包、架构与内含应用文件，尚未做 Windows 真机安装验证。

## 第一次使用

登录易拓或添加自己的服务地址和密钥。打开工作区，在输入框写「只读：列出当前目录的文件」。默认在写入、编辑和执行命令前确认。终端命令以本机账号权限运行，没有命令沙箱。要把项目约定留给下次，在「记忆」中选择「本项目」。
