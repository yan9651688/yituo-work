# 安装易拓·Work 1.2.3

从 [GitHub 发布页](https://github.com/yan9651688/yituo-work/releases/tag/v1.2.3) 选择与你的系统相符的文件，再下载同一版本的 [SHA256SUMS.txt](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/SHA256SUMS.txt)。

| 系统 | 安装文件 | 如何打开 |
| --- | --- | --- |
| Apple 芯片，macOS 12 或更高 | [DMG](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/YituoWork-1.2.3-mac-arm64.dmg) | 打开磁盘映像，将「易拓·Work」拖入「应用程序」。 |
| 同上，使用压缩包 | [Mac ZIP](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/YituoWork-1.2.3-mac-arm64.zip) | 解压后把应用移入「应用程序」。 |
| Windows x64 | [EXE](https://github.com/yan9651688/yituo-work/releases/download/v1.2.3/YituoWork-1.2.3-win-x64.exe) | 核对文件后运行安装程序。 |

Mac 包使用本地临时签名，未经 Apple 公证。Windows 安装程序没有发布者签名。此版本没有提供 Intel Mac 安装包。`Work-1.2.3-architecture.zip` 是可离线浏览的架构图。

## 核对下载

在下载目录中算出文件的 SHA-256，与清单里**同名文件**的值逐位比较。哈希相同只能确认这次下载和清单记录的文件一致，不能代替发布者签名。

macOS 终端可逐个核对已下载的文件。

```sh
shasum -a 256 YituoWork-1.2.3-mac-arm64.dmg
```

Windows PowerShell 可这样查看。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\YituoWork-1.2.3-win-x64.exe
```

若校验不符，请停止安装并从发布页重新下载。系统拦截或来源存疑时，保留系统保护，先核对版本、下载地址和文件名。仍有问题可[反馈安装问题](https://github.com/yan9651688/yituo-work/issues)，附上系统版本、芯片类型、文件名和已去掉个人信息的错误提示。请勿附上密钥或工作区内容。

## 发布包验证

[Mac 测试](https://github.com/yan9651688/yituo-work/actions/runs/49471221027)核对 DMG 摘要后挂载并复制应用，检查 arm64、签名完整性和版本。[Windows 测试](https://github.com/yan9651688/yituo-work/actions/runs/49471221665)核对 EXE 摘要后执行当前用户静默安装，测试完成后卸载并检查应用文件已移除。

两个 GitHub 托管环境各通过 7 项桌面测试，包括同名模型选连接、暂停记忆、重启接续、52 轮长对话和读取失败恢复。均使用本地模拟服务。两端的 `app.asar` SHA-256 相同，为 `ba5fc29aebec8f3f4a18df7b0d0442f31fa2903b2a260864bc843f27e73c429d`。安装文件的摘要以发布清单为准。

测试未覆盖通过浏览器首次下载后可能出现的系统提示，也未使用个人账号迁移数据。

## 升级已有版本

先保存工作，等命令结束再退出旧版。保留上一个可用版本的安装包和本机数据备份。安装后先核对已有会话、模型连接和审批偏好，再继续任务。若手动选择的连接已移除，在模型菜单重新选择。

本次在隔离的 macOS 数据目录里，分别将 1.1.0、1.2.0、1.2.1 升级到 1.2.2。每组打开两次，核对会话正文、用量、全局与项目记忆和设置。测试目录没有已保存的真实连接。[独立 Mac 构建测试](https://github.com/yan9651688/yituo-work/actions/runs/49469750935)另用测试连接覆盖保存、切换和重启。

### 旧版已保存连接

[Windows 升级测试](https://github.com/yan9651688/yituo-work/actions/runs/49473260225)先在 1.2.1 保存测试连接。1.2.2 用原连接继续请求，重启两次后仍可接续。[独立 Mac 升级测试](https://github.com/yan9651688/yituo-work/actions/runs/49473257403)中，旧版成功保存并完成对话，新版还没显示窗口就超时。尚未确认超时原因。

Mac 上若启动时长时间没有窗口，请检查系统是否在等待你处理钥匙串提示。只在确认应用来源后决定是否授权。若仍无法打开，请先退出，保留数据和原安装包，勿删除连接文件、会话和记忆。此时应用内的「重试读取」尚不可用。

## 连接未读出

1. 先检查系统钥匙串或凭据服务，再点「重试读取」。连接未读出时，应用保留原配置，防止新内容覆盖它。
2. 如果仍读不出，可以退出应用并从自己的备份恢复。也可以选「备份重连」。点「取消」会保留原状，点「确认备份」会移动原连接配置，之后需重新登录或添加连接。备份不会修复损坏的文件。
3. 备份在应用数据目录内的 `connection-backup-随机后缀/secrets.json`。macOS 数据目录为 `~/Library/Application Support/YituoWork`，Windows 为 `%APPDATA%\YituoWork`。会话和记忆留在原处。请妥善保管备份，不要把文件发到问题区。

如果配置在读取失败后已变化，备份操作会停止，请先重试读取。使用系统加密的连接可能依赖原系统账号。系统安全存储不可用时，Work 会拒绝保存新密钥。

## 第一次使用

登录易拓或添加自己的服务地址和密钥。打开工作区，在输入框写「只读：列出当前目录的文件」。默认在写入、编辑和执行命令前确认。终端命令以本机账号权限运行，没有命令沙箱。要把项目约定留给下次，在「记忆」中选择「本项目」。
