# 安装易拓·Work 1.2.3

**Mac 升级前请备份数据并保留旧安装包。** 已保存的连接可能需要系统重新授权。请先看[升级结果](#旧版已保存连接)。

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

用公开链接下载 1.2.3 的三个安装文件，逐一核对 SHA-256。Mac 挂载 DMG 或解压 ZIP 后，检查应用版本、架构与签名完整性。Windows 为当前用户静默安装，运行后卸载，并检查可执行文件和应用归档均已移除。

| 公开包 | 常规桌面测试 | 已保存连接的升级 |
| --- | --- | --- |
| [Mac DMG 首轮](https://github.com/yan9651688/yituo-work/actions/runs/49479334442) · [复测](https://github.com/yan9651688/yituo-work/actions/runs/49479889529) · [对照](https://github.com/yan9651688/yituo-work/actions/runs/49481438288) | 3 轮各 9 项通过 | [独立源码构建未能完成接续](#旧版已保存连接) |
| [Mac ZIP](https://github.com/yan9651688/yituo-work/actions/runs/49480442319) | 9 项通过 | 本次未测 |
| [Windows EXE 首轮](https://github.com/yan9651688/yituo-work/actions/runs/49479335840) · [复测](https://github.com/yan9651688/yituo-work/actions/runs/49479889880) · [对照](https://github.com/yan9651688/yituo-work/actions/runs/49481438037) | 3 轮各 9 项通过 | 从 1.2.2 和 1.2.1 分别升级，均通过 |

常规测试涵盖同名模型选择、慢连接恢复、同一签名下读取旧格式、暂停记忆和重启接续等。使用 GitHub 托管的 Apple 芯片 Mac 和 Windows Server 2025、隔离目录、合成数据与模拟服务。未使用个人账号，未覆盖用户在浏览器下载后遇到的系统提示。

[逐次记录](./measurements/packaged-1.2.3.csv)列出安装文件摘要、应用内容摘要和滚动采样。每次打开 52 轮对话和 300 行改动，[滚动预热一次再采样 120 个间隔](../tests/e2e/scroll.ts)。DMG 前两次分别有 1 次与 3 次超过 50 毫秒，最长分别为 69.1 与 366.7 毫秒。ZIP 这一轮最长为 19.1 毫秒。用例检查滚动位置与横向溢出，没有设置帧率门槛。

最后一轮 DMG 和 EXE 在同一窗口滚动后，保持静止再采 120 个间隔。Mac 滚动和静止时的第 95 百分位分别为 17.8 和 33.3 毫秒，Windows 均为 15.7 毫秒。Mac 静止时也有一次超过 50 毫秒。该轮没有复现 366.7 毫秒的间隔，成因尚未确定。

另外下载了 1.2.3 标签的源码压缩包，核对 409 个文件并按锁文件独立构建。主进程、预加载和界面共 9 个编译文件，逐个与 Mac 和 Windows 包里的文件比较，内容相同。

## 升级已有版本

先保存工作，等命令结束再退出旧版。保留上一个可用版本的安装包和本机数据备份。安装后先核对已有会话、模型连接和审批偏好，再继续任务。

本次在 macOS 隔离目录里分别从 1.1.0、1.2.0、1.2.1、1.2.2 升级到 1.2.3。各打开新版两次，核对会话正文、用量、全局与项目记忆和设置。这四组没有保存连接。

### 旧版已保存连接

**Mac 请留意系统授权。** [另一次升级测试](https://github.com/yan9651688/yituo-work/actions/runs/49478231891)先在 1.2.2 保存测试连接，再用 1.2.3 打开。新版窗口能响应，重新加载后仍显示「正在读取连接」。等待期间不能备份重连或退出账号。原文件保持不变。测试结束时系统尚未返回读取结果，跨版本自动接续仍未验证。

若系统要求授权，请先核对应用来源，再决定是否允许。窗口关闭后进程也可能等待系统返回。请先处理系统提示，勿删除连接、会话或记忆。读取失败后才会出现「重试读取」。

Windows 分别用 [1.2.1](https://github.com/yan9651688/yituo-work/actions/runs/49479889880) 和 [1.2.2](https://github.com/yan9651688/yituo-work/actions/runs/49479335840) 保存测试连接。安装 1.2.3 后用原连接继续同一会话，两组各重启两次，仍能接续。

## 模型列表超时

手选的模型和连接暂时不可用时，即使另一条连接提供同名模型，发送也会暂停。连接恢复后，打开「设置」里的「令牌池」，点「刷新模型」。也可以在模型菜单主动改选其他连接。草稿会保留。

## 连接未读出

1. 先检查系统钥匙串或凭据服务，再点「重试读取」。连接未读出时，应用保留原配置，防止新内容覆盖它。
2. 如果仍读不出，可以退出应用并从自己的备份恢复。也可以选「备份重连」。点「取消」会保留原状，点「确认备份」会移动原连接配置，之后需重新登录或添加连接。备份不会修复损坏的文件。
3. 备份在应用数据目录内的 `connection-backup-随机后缀/secrets.json`。macOS 数据目录为 `~/Library/Application Support/YituoWork`，Windows 为 `%APPDATA%\YituoWork`。会话和记忆留在原处。请妥善保管备份，不要把文件发到问题区。

如果配置在读取失败后已变化，备份操作会停止，请先重试读取。使用系统加密的连接可能依赖原系统账号。系统安全存储不可用时，Work 会拒绝保存新密钥。

## 第一次使用

登录易拓或添加自己的服务地址和密钥。打开工作区，在输入框写「只读：列出当前目录的文件」。默认在写入、编辑和执行命令前确认。终端命令以本机账号权限运行，没有命令沙箱。要把项目约定留给下次，在「记忆」中选择「本项目」。
