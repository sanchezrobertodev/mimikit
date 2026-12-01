Hi! I’m an indie game developer from China, and I’ve really enjoyed using this project. This PR includes a few changes based on how I use it in my day-to-day work. I’ve listed each change below, along with what I was able to test.

If you’d prefer to review any of these changes separately, I’d be happy to split them into individual PRs.

I’m still learning to code and used ChatGPT to help implement these changes. If you spot an issue or have suggestions, I’d be happy to look into them.

Thanks for building and maintaining this project!

你好！我是一名来自中国的独立游戏开发者。我很喜欢用这个项目，也根据自己的使用习惯和需求做了几项改动。这次把代码一起提交了，下面列出了每项改动和我实际测试过的内容。

如果你希望单独审查或合并其中某一项，我很乐意把它拆成独立的 PR。

我的编程经验有限，开发时用了 ChatGPT 辅助。如果你发现问题，或者有调整建议，欢迎告诉我，我会再检查。

谢谢你做了这个项目，也谢谢你一直以来的维护！

## Changes since Mimikit v0.16.0

The six commits cover five review topics. I’ve grouped the two Windows changes together because the tray icon and the global shortcut use the same code to bring the window back.

| Feature | What changed | What I tested |
| --- | --- | --- |
| Preview keys · `8f0430b` | Space opens the side panel and Enter opens full screen by default. A switch in Settings → General swaps them. The welcome screen and shortcut guide follow the setting. | Checked both key mappings and the key names shown in the welcome text and shortcut guide in all seven languages. |
| Windows tray and global shortcut · `19a0ae6`, `6fd1e42` | Closing the window offers Quit or Minimize to tray. Mimikit can remember the choice, and it can be changed in Settings → General. While Mimikit is running, the configurable global shortcut (default `Ctrl+Shift+M`) brings it to the foreground. | Checked quitting, hiding to the tray and restoring the window. Tried the shortcut with Mimikit behind another window, minimized and in the tray. Changed the binding, restarted, and tried an occupied combination to verify the previous binding still worked. |
| Texture filtering by folder or file · `5f76e6e` | A pixel-art folder can use nearest-neighbor filtering, while individual images or models can use linear filtering. A file override takes priority over the nearest folder override. Choosing **Inherit** restores the parent setting. | Checked a parent folder, a nested override and a file override, then removed the overrides and checked inheritance again. Also checked that the rules survived a restart. |
| Backgrounds for transparent images · `e502fbd` | The side panel and full-screen viewer offer checkerboard, white, black and gray backgrounds. The choice also applies to image thumbnails and is remembered between sessions. | Used a PNG with transparent, half-transparent and opaque pixels. Checked the four backgrounds, the thumbnail and full-screen views, and the saved choice after a restart. The original PNG bytes stayed identical. |
| Hide assets by folder · `468a002` | Right-click one or more assets to hide them. A disclosure at the bottom of each folder shows its hidden assets. The folder’s context menu can also expand them. **Unhide selected** returns assets to the regular list. | Checked grid and list views, a selection spanning two folders, a folder with every asset hidden, and restoring one file. After a restart, hidden files were still marked and each folder started collapsed. |

Desktop interaction testing was on Windows. On this branch I also ran the frontend production build, all 18 frontend test files, the feed test and the Rust library suite (96 passed, 3 ignored). The locale catalog check covered 32 files per language. I separately checked 33 feature-related strings in English, German, Spanish, French, Japanese, Brazilian Portuguese and Simplified Chinese, including placeholder substitution, the tray-icon error and Windows/macOS key labels.

## 自 Mimikit v0.16.0 起的功能改动

六次功能提交可以按五项评审。Windows 托盘和全局唤回共用恢复主窗口的逻辑，建议放在同一个 PR 中。其余四项可各自评审。

| 功能 | 使用方式 | 实际验证 |
| --- | --- | --- |
| 预览快捷键 · `8f0430b` | 默认空格打开侧边预览，回车打开全屏。在「设置 → 常规」可以互换，欢迎页和快捷键帮助也会更新。 | 检查了两种键位映射，以及七种语言的欢迎提示和快捷键帮助中显示的按键。 |
| Windows 托盘与全局唤回 · `19a0ae6`、`6fd1e42` | 关闭窗口时可以退出或最小化到托盘，可记住选择，也可在「设置 → 常规」更改。Mimikit 运行期间，按全局快捷键即可将窗口唤回前台，默认是 `Ctrl+Shift+M`。 | 验证了退出、收进托盘、从托盘恢复，以及窗口被遮挡、最小化和收进托盘时的唤回。也测试了更换组合键、重启保留设置，以及新组合键被占用时原快捷键仍可用。 |
| 按目录或文件设置纹理过滤 · `5f76e6e` | 像素画目录可用「最近邻」保持锐利，其中单个图片或模型可改用「线性」平滑显示。文件设置优先，其次取最近一级有设置的目录。选择「继承上级设置」即可撤销本级覆盖。 | 检查了父目录继承、子目录和单文件覆盖、撤销覆盖后的结果，以及重启后的设置保留。 |
| 透明图片预览背景 · `e502fbd` | 侧边和全屏预览可选棋盘格、白、黑、灰四种背景。图片缩略图共用该选择，重启后会记住。 | 用一张包含全透明、半透明和不透明像素的 PNG 检查了四种背景、缩略图、全屏预览及重启保留，并核对了原图的文件内容。 |
| 按目录折叠隐藏素材 · `468a002` | 右键可隐藏一个或多个选中素材。点击目录底部的入口或右键目录，可以展开本层隐藏的素材。右键「取消隐藏」可让素材回到常规列表。 | 验证了网格和列表、跨目录多选、整层全部隐藏以及单独恢复文件。重启后隐藏标记仍在，各目录重新收起。 |

桌面交互在 Windows 上实测。本分支还通过了前端生产构建、18 个前端测试文件、更新订阅源测试和 Rust 库测试（96 项通过，3 项按项目设置跳过）。语言资源校验覆盖每种语言的 32 个文件。另对英语、德语、西班牙语、法语、日语、巴西葡萄牙语和简体中文逐项检查了 33 条功能文案，包括占位符替换、托盘错误提示，以及 Windows 和 macOS 的快捷键文字。
