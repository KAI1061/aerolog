# AEROLOG · 航迹

一个为飞机摄影爱好者准备的私人影像档案。记录拍过的每一架飞机，保存注册号、机型、航司代码、拍摄时间、机场、机位、设备、彩绘信息和备注，并支持本地 / 云端两种保存方式。

界面是深色、克制的航空编辑风，桌面端和手机端均为独立适配。

![AEROLOG 桌面端预览](docs/preview-desktop.png)

| 手机端 | 手机端详情预览 | 航司代码与货运候选 |
| --- | --- | --- |
| ![手机端预览](docs/preview-mobile.png) | ![手机端详情预览](docs/preview-detail-mobile.png) | ![航司代码与货运候选](docs/preview-airline-mobile.png) |

## 功能

- **添加与编辑档案**：照片、注册号、机型、航司代码、拍摄时间、机场、机位、设备、镜头、彩绘与备注。
- **EXIF 自动填写**：选择照片后读取拍摄时间、设备、镜头等 EXIF 信息，自动填入空字段；EXIF 自带时区时优先使用，否则按用户选择的时区录入，默认北京时间 UTC+8。信息不完整时会提示。
- **批量导入**：一次最多 20 张；首屏总览缩略图，可删除、可统一填写一致的机场 / 机位 / 设备，再逐张补充注册号等信息并一起保存。
- **航司代码输入**：使用 `MU`、`CA`、`CZ` 等 IATA 代码，内置常用航司表；输入后弹出紧凑的候选面板，按代码前缀筛选，选中后自动补全航司名称。手机端不再调用系统全屏选择器。
- **货运航司**：内置 FX、CV、CK、5X、O3 等 20+ 国内外货运代码，候选项会标注「货运」。
- **自定义记录控件**：机型、机场、机位、设备、彩绘名称使用内联二级候选面板；拍摄时间使用自绘日历与时间面板，手机端不再调用系统 datalist / 日期选择器。机场、机位、设备、彩绘候选只汇总已保存档案里出现过的值，不内置静态选项；机型仍保留常用机型表。
- **彩绘档案**：可标记是否为彩绘，选择「是」后填写彩绘名称；档案卡显示彩绘标签，详情显示彩绘名称。
- **统计**：底部导航新增「统计」区域，用环形扇形图展示所有档案的机场占比、机位占比，并给出总架次、机场数、机位数、航司数。
- **更精简的导航**：手机底部只保留「档案 / 记录 / 统计」；数据管理已合并到顶部的存储按钮，点击即可打开存储与数据面板。
- **照片处理**：选择或拖拽照片，浏览器自动压缩到最长边 1800px，再保存。
- **预览详情**：大图预览、完整参数、上一架 / 下一架切换、查看原图。
- **检索与筛选**：按注册号、机型、航司代码、彩绘名称、机位、设备、备注搜索；按机位筛选；一键「仅看彩绘」；按拍摄时间 / 注册号 / 添加时间排序。
- **本地模式**：使用 IndexedDB 保存，照片一并存入浏览器；不需要网络，容量远大于 localStorage。
- **云端模式**：内置 Node 服务，档案保存在 `data/entries.json`，照片上传到 `data/uploads/`，可从不同设备访问同一个服务地址。
- **数据管理**：导出 / 导入 JSON 备份、本机与云端合并迁移、清空、移除示例档案。
- **响应式**：桌面三栏 / 平板两栏 / 手机单栏，手机端提供底部导航与全屏编辑面板。
- **深色细节**：自适应格栅纹理、轻颗粒、焦点样式、减少动态偏好支持。

## 快速启动

需要 Node.js 18 或更新版本。

```bash
cd aerolog
npm start
```

然后打开：

```text
http://127.0.0.1:4173
```

Windows 也可以直接双击 `start-aerolog.cmd`。该脚本会以 `HOST=0.0.0.0` 启动，允许同一 Wi-Fi 下的手机访问。

自定义端口：

```bash
# PowerShell
$env:PORT=8080; npm start

# macOS / Linux
PORT=8080 npm start
```

`npm start` 默认只监听 `127.0.0.1`；`start-aerolog.cmd` 默认监听 `0.0.0.0`。如果希望同一局域网内的手机访问云端模式：

```bash
# PowerShell（会打印本机局域网地址）
$env:HOST="0.0.0.0"; npm start

# macOS / Linux
HOST=0.0.0.0 npm start
```

然后在手机浏览器打开 `http://<电脑局域网 IP>:4173`。跨设备使用前，请阅读下方的安全说明。

### EXIF 与批量导入

选择单张照片时，AEROLOG 会在浏览器本地读取 EXIF，并自动填入拍摄时间、相机 / 手机、镜头等空字段。若 EXIF 里带有 `OffsetTimeOriginal` 或 `OffsetTime`，时区以照片记录为准；没有时区时，使用照片区下方的「EXIF 时区」选择，默认北京时间 `UTC+8`。EXIF 被微信、社交软件或截图剥离时，会弹出提示，仍可手动填写。

拍摄时间字段现在是只读文本 + 自绘日历按钮，点击后在表单内展开日历与时间输入；机型、机场、机位、设备、彩绘名称使用内联二级候选面板。所有控件都在页面内展开，不调用系统 datalist、日期或时间选择器。

机场、机位、拍摄设备、彩绘名称的候选只来自你已经保存的档案：新记录保存后会出现在下一次的候选里，不再提供内置城市 / 设备 / 彩绘列表。机型仍保留一份常用机型表，航司代码也继续使用内置 IATA 表。

编辑面板照片区下方新增一行：左侧「批量导入」，右侧「EXIF 时区」。批量导入规则：

- 一次最多 20 张；超出时会提示并只取前 20 张。
- 导入后先进入「全局预览」：每张缩略图右上角可单独移除，也可以统一填写机场、机位、设备。只有所有照片该字段完全一致时才可统一修改；不一致的字段会锁定，需要到单张页面分别填写。
- 用照片下方的 `‹ 01 / 20 ›` 选择栏进入每张照片的详情页；每张照片各自读取并填入 EXIF，注册号等信息逐张补齐。
- 点「保存全部」时逐张校验注册号与拍摄时间；缺项的记录会自动跳到对应照片。本地模式和云端模式都支持批量保存。

> EXIF 解析只读取拍摄时间、设备、镜头等字段，不读取 GPS；全部在浏览器内完成，不发送到第三方。社交软件转发或截图通常会删除 EXIF，此时自动填写会失效，这是照片文件本身的限制。

| 自定义时间面板 | 批量导入总览 |
| --- | --- |
| ![自定义时间面板](docs/preview-exif-desktop.png) | ![批量导入总览](docs/preview-batch-desktop.png) |

| 手机端批量入口 | 手机端时间面板 | 手机端批量总览 |
| --- | --- | --- |
| ![手机端批量入口](docs/preview-batch-launch-mobile.png) | ![手机端时间面板](docs/preview-exif-mobile.png) | ![手机端批量总览](docs/preview-batch-mobile.png) |

![批量逐张编辑](docs/preview-batch-item-desktop.png)

### 拍摄分布

![拍摄分布](docs/preview-stats-desktop.png)

机场与机位图表基于全部档案统计，不受档案库搜索和筛选影响。分类超过 7 项时，其余项会合并为「其他」。

## 部署到 GitHub Pages：随时随地打开（仅静态预览）

> 当前版本已发布到 [KAI1061/aerolog](https://github.com/KAI1061/aerolog)，线上地址为 <https://kai1061.github.io/aerolog/>。该仓库已存在 Git 历史，更新时不要重新 `git init`，直接提交并推送即可；下面的「第一次发布」步骤仅用于全新仓库。

GitHub Pages 只能托管静态网页，不能运行 `server.mjs`。所以：

- ✅ 可以部署当前前端，用手机随时打开页面，并用浏览器本地存储查看 / 添加档案。
- ❌ 云端同步不可用；在 GitHub Pages 上不会连接到你电脑上的 Node 服务。
- 要用另一台设备查看已有档案，请先在电脑上「导出备份」，再在手机的 Pages 站点里「导入备份」。

仓库已经包含 `.github/workflows/pages.yml`，只会把纯静态的 `public/` 目录发布到 Pages，不会上传 `data/` 里的个人数据。

### 用 GitHub Desktop 发布（推荐给不熟悉 Git 的人）

1. 注册 / 登录 GitHub，安装 [GitHub Desktop](https://desktop.github.com/)。
2. 在 GitHub Desktop 里选择 **File → Add local repository**，选择本目录 `aerolog`。如果提示不是 Git 仓库，按提示创建仓库。
3. 填写提交信息（例如 `AEROLOG 1.4.3`），点击 **Commit to main**。
4. 点击 **Publish repository**，建议勾选 **Public**（GitHub Pages 免费版需要公开仓库），然后发布。
5. 打开该仓库的 **Settings → Pages**，在 **Build and deployment → Source** 选择 **GitHub Actions**。仓库里的工作流会自动构建，约 1–2 分钟后上线。
6. 访问 `https://你的用户名.github.io/仓库名/`。例如仓库名是 `aerolog`，地址就是 `https://你的用户名.github.io/aerolog/`。

> 如果第一次推送时 Pages 还没有启用，工作流可能失败。启用 Pages 后，打开仓库的 **Actions → Deploy AEROLOG preview to GitHub Pages → Run workflow** 手动运行一次即可。

### 用命令行发布

```bash
cd aerolog
git init
git add .
git commit -m "AEROLOG 1.4.3"
git branch -M main
git remote add origin https://github.com/你的用户名/aerolog.git
git push -u origin main
```

推送后在 GitHub 仓库的 **Settings → Pages → Source** 选择 **GitHub Actions**。

### 在手机上查看自己的档案

1. 电脑上打开 AEROLOG，进入「存储与数据」→「导出备份」，得到一个 JSON 文件（包含所有照片）。
2. 把这个文件传到手机（微信文件传输、AirDrop、网盘、数据线均可）。
3. 手机打开 Pages 地址，进入「存储与数据」→「导入备份」，选择 JSON。
4. 可以把这个网页「添加到主屏幕」，以后像 App 一样打开。

> 页面数据保存在当前手机浏览器里。换手机、清除浏览器数据前，请重新导出 JSON 备份。不要把包含私人照片的备份文件提交到公开仓库；`.gitignore` 已排除 `aerolog-backup-*.json`。

> 如果需要电脑与手机自动同步、在任何设备上保存到同一个云端，GitHub Pages 不够，需要部署带持久存储的 Node 服务，或把存储层改成 Supabase 等云数据库。当前 Node API 没有内置登录鉴权，不能直接公开暴露到互联网。

## 两种存储模式

| | 本地存储 | 云端存储 |
| --- | --- | --- |
| 数据位置 | 当前浏览器的 IndexedDB | 服务端 `data/entries.json` |
| 照片位置 | 压缩后内嵌在 IndexedDB | `data/uploads/` 文件 |
| 需要服务 | 否（页面本身需要能打开） | 是，`server.mjs` 必须运行 |
| 跨设备 | 否 | 是，访问同一个服务地址即可 |
| 切换方式 | 顶栏「本地存储 / 云端存储」→ 存储与数据 | 同左 |

两种模式的数据默认互相独立。可在「存储与数据」中：

- 本地 → 云端：把本机档案合并上传到云端，照片一并上传。
- 云端 → 本机：把云端档案复制到本机，云端照片会转成内嵌数据，离线也能查看。
- 导出备份会打包完整的 JSON；云端模式下会把上传的照片嵌入备份文件。

> 示例记录都带有「示例」标记，可在「存储与数据」或档案库顶部一键移除。示例照片为本人的实拍照片，详见 [CREDITS.md](CREDITS.md)。

## 数据与备份

- 本地数据保存在当前站点的 IndexedDB 中。清除浏览器站点数据会一并清除本地档案，请定期导出 JSON。
- 云端数据在项目目录的 `data/` 下。直接备份整个 `data/` 目录也能保留云端档案和图片。
- JSON 备份包含所有元数据；本地照片是 data URL，云端照片在导出时会内嵌。
- 删除档案不会自动删除已经上传但不再被引用的云端图片文件，可定期清理 `data/uploads/`。

## 项目结构

```text
aerolog/
├─ server.mjs                 # 静态文件 + 云端 JSON API + 图片上传
├─ package.json
├─ start-aerolog.cmd          # Windows 启动脚本
├─ data/                      # 运行时生成
│  ├─ entries.json            # 云端档案
│  └─ uploads/                # 云端照片
├─ public/
│  ├─ index.html
│  ├─ styles.css
│  ├─ js/app.js               # 界面、IndexedDB、云端同步
│  ├─ js/airlines.js          # 常用航司代码表（含货运标记）
│  ├─ js/catalog.js           # 常用机型候选
│  ├─ js/samples.js           # 示例档案
│  ├─ vendor/exifr.esm.mjs    # 本地打包的 EXIF 解析库
│  └─ assets/samples/         # 示例照片
├─ docs/                      # README 预览图
├─ README.md
└─ CREDITS.md
```

## 云端 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 云端状态 |
| GET | `/api/entries` | 读取全部档案 |
| POST | `/api/entries` | 新建；同一 `id` 会更新 |
| PUT | `/api/entries/:id` | 更新档案 |
| DELETE | `/api/entries/:id` | 删除档案 |
| DELETE | `/api/entries?confirm=all` | 清空全部档案 |
| POST | `/api/uploads` | 接收 base64 图片，返回 `/uploads/...` |
| DELETE | `/api/uploads/:file` | 删除单张上传图片 |

## 安全说明

这是一个单用户、自托管的个人应用，**没有内置账号与鉴权**。不要直接把 Node 服务暴露在公网。如需公网访问，请放在带身份验证的反向代理（例如 Caddy / Nginx + Basic Auth）之后，或只在可信内网使用。

服务端只接受 JPG / PNG / WebP / GIF，单张上限 8MB；请求体上限 20MB；静态文件做了路径穿越防护，并设置了 CSP 等安全响应头。

## 浏览器支持

推荐使用最近版本的 Chrome、Edge、Safari 或 Firefox。应用依赖 IndexedDB、`dialog`、ES Modules 和 `createImageBitmap`（后者不可用时自动回退）。照片压缩依赖 Canvas。

## 设计说明

- 字体优先使用 Bahnschrift / Segoe UI / 苹方 / 微软雅黑；等宽数字使用 Cascadia Code 等系统字体，不依赖外部字体网络。
- 主色 `#d6ff66` 只用于操作与状态强调，页面主体保持低饱和的墨黑与灰绿。
- 所有图标使用内联 SVG sprite，不依赖外部 CDN。
- 示例封面是本地媒体资源，离线加载不会请求第三方图片。

## 许可

代码可自由用于个人项目。示例照片为本人的实拍照片，请勿将照片本身作为素材再分发。
