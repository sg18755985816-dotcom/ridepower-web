# 骑行功率 RidePower · 网页版

连接智骑（ThinkRider）X2 Max 等智能骑行台与蓝牙心率带，实时显示
**功率 / 踏频 / 速度 / 心率**，带 3 分钟功率曲线和骑行记录小结。

纯静态站点：`index.html` + `styles.css` + `app.js` + `parsers.js` + PWA。

## 浏览器要求（重要）

- 使用 **Web Bluetooth API**，且必须在 **HTTPS 或 localhost** 安全上下文中运行。
- Windows / Android：Chrome（或 Edge）。
- iPhone：Safari 不支持 Web Bluetooth，请用 **Bluefy** 浏览器打开。
- 因此部署后请通过 HTTPS 域名访问（例如 Cloudflare Tunnel 子域名），
  直接用 `http://局域网IP:8082` 打开时蓝牙不可用（页面会给出提示，演示模式仍可看）。

## 蓝牙协议（标准 BLE）

- 骑行台：FTMS `0x1826` / Indoor Bike Data `0x2AD2`（flags 逐字段解析），
  连接后订阅 Control Point `0x2AD9` indication 并写 Request Control `0x00`；
  兼容 Cycling Power `0x1818`/`0x2A63`、CSC `0x1816`/`0x2A5B`（轮径默认 2096mm）。
- 心率带：Heart Rate `0x180D` / `0x2A37`。
- 分别点「连接骑行台」「连接心率带」在系统弹窗中选设备；断线自动重连。
- 注意：骑行台同一时间通常只能连一个 App，连接前请关掉智骑官方 App / Zwift 等占用蓝牙的应用。

## 功能

- 功率超大字（可调 1/3/5/10 秒平滑）+ 瞬时功率
- 踏频 / 速度 / 心率 / 阻力档位四宫格
- 最近 3 分钟功率曲线（Canvas）
- 开始 / 暂停 / 结束记录，平均/最大功率、平均心率小结
- Wake Lock 保持常亮、演示模式（模拟数据，明确标注）
- 无数据时显示 `--`，不显示假数据；数据超时自动清零显示

## 部署（Dockge）

与现有服务一致：公开 GitHub 仓库 `sg18755985816-dotcom/ridepower-web` +
Dockge 新建 stack，粘贴 `docker/docker-compose.yml` 内容部署。
容器 nginx 监听宿主机 **8082**，启动时从 codeload.github.com 拉取最新代码；
之后更新代码只需重启容器。再用 Cloudflare Tunnel 把子域名
（如 `ridepower.gzmfps.xyz`）转发到 `http://127.0.0.1:8082` 即可 HTTPS 访问。

## 本地测试

```bash
node --check app.js && node tools/test-parsers.js   # 解析单元测试
python3 -m http.server 8000                          # 打开 http://localhost:8000
```
