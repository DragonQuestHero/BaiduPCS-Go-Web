# 声明

## 这不是我写的 那天我走路上 看见一个U盘 我就捡起来了 然后发现里面有看不懂的文件 我就上传到了github 希望大家帮我看看这是什么东西

### 万一出了什么问题 你就说是你写的 不要把我供出来! 

<h1 align="center">
	<img src="1.png" >
	<br>
	<br>
</h1>


# BaiduPCS-Go Web 管理台迁移与部署文档

## 1. 项目简介

这是一个基于 `Node.js + Express` 的轻量网页管理台，底层通过 `BaiduPCS-Go` 命令行程序操作百度网盘。

当前版本提供这些核心能力：

- `BDUSS` 登录
- 文件/目录列表
- 上传文件
- 下载任务
- 下载保存目录设置
- 创建目录
- 重命名
- 删除
- 复制
- 移动
- 搜索文件
- 离线下载任务添加
- 离线下载任务查询 / 列表 / 取消 / 删除
- 高级命令执行

## 2. 迁移后最小目录

迁移时只需要保留下面这些文件：

```text
/home/BaiduPCS-Go-Web
├─ BaiduPCS-Go
├─ index.js
├─ package.json
├─ package-lock.json
├─ DEPLOY.md
└─ node_modules/
```

运行时会自动创建这些目录或文件：

- `uploads/`
- `web-downloads/`
- `download-state.json`
- `server.log`

## 3. 环境要求

- Linux x86_64
- Node.js 18 及以上
- npm 8 及以上
- `BaiduPCS-Go` 可执行文件

检查方式：

```bash
node -v
npm -v
./BaiduPCS-Go -v
```

## 4. 部署步骤

### 4.1 解压迁移包

假设迁移包名为 `BaiduPCS-Go-Web-migrate.tar.gz`：

```bash
mkdir -p /home/BaiduPCS-Go-Web
tar -xzf BaiduPCS-Go-Web-migrate.tar.gz -C /home/BaiduPCS-Go-Web
cd /home/BaiduPCS-Go-Web
```

### 4.2 确认可执行权限

```bash
chmod +x ./BaiduPCS-Go
```

### 4.3 安装依赖

如果迁移包里没有 `node_modules`，执行：

```bash
npm install
```

如果迁移包里已经带了 `node_modules`，可以直接跳过这一步。

### 4.4 建议设置 User-Agent

```bash
./BaiduPCS-Go config set -user_agent "netdisk;P2SP;3.0.0.8;netdisk;11.12.3;ANG-AN00;android-android;10.0;JSbridge4.4.0;jointBridge;1.1.0;"
```

## 5. 启动方式

### 5.1 前台启动

```bash
cd /home/BaiduPCS-Go-Web
node index.js
```

启动成功会输出：

```text
Listening on port: 3000
```

### 5.2 后台启动

```bash
cd /home/BaiduPCS-Go-Web
nohup sh -c 'node index.js > /home/BaiduPCS-Go-Web/server.log 2>&1 < /dev/null' >/dev/null 2>&1 &
```

查看端口：

```bash
ss -ltnp | grep 3000
```

查看日志：

```bash
tail -f /home/BaiduPCS-Go-Web/server.log
```

## 6. 建议的 systemd 方式

如果你希望迁移后稳定运行，建议直接使用 `systemd`。

创建服务文件：

```bash
cat >/etc/systemd/system/baidupcs-web.service <<'EOF'
[Unit]
Description=BaiduPCS-Go Web
After=network.target

[Service]
Type=simple
WorkingDirectory=/home/BaiduPCS-Go-Web
ExecStart=/usr/bin/node /home/BaiduPCS-Go-Web/index.js
Restart=always
RestartSec=3
User=root
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
```

启用并启动：

```bash
systemctl daemon-reload
systemctl enable baidupcs-web
systemctl start baidupcs-web
```

查看状态：

```bash
systemctl status baidupcs-web
journalctl -u baidupcs-web -f
```

## 7. 访问方式

浏览器访问：

```text
http://服务器IP:3000/
```

## 8. 运行时说明

### 8.1 登录

网页登录底层对应：

```bash
./BaiduPCS-Go login -bduss=你的BDUSS
```

### 8.2 列目录

网页列目录底层对应：

```bash
./BaiduPCS-Go ls -l /目标目录
```

### 8.3 下载任务

网页下载不是直接跳百度直链，而是创建下载任务，由服务端调用：

```bash
./BaiduPCS-Go download --saveto 保存目录 --mode pcs --retry 1 --ow 网盘文件路径
```

### 8.4 离线下载任务

离线下载和普通下载是两套东西：

- 普通下载：把已经在你网盘里的文件下载到服务器目录
- 离线下载：把外部链接先离线保存到百度网盘

离线下载底层命令：

```bash
./BaiduPCS-Go offlinedl add -path=/保存到的网盘目录 资源地址
./BaiduPCS-Go offlinedl query 任务ID
./BaiduPCS-Go offlinedl list
./BaiduPCS-Go offlinedl cancel 任务ID
./BaiduPCS-Go offlinedl delete 任务ID
```

## 9. 常见问题

### 9.1 登录失败

先直接测试：

```bash
./BaiduPCS-Go login -bduss=你的BDUSS
```

如果命令行失败，网页也会失败。

### 9.2 下载直链报 `user is not authorized`

这是百度直链鉴权问题，所以当前项目走的是服务端下载任务，不是浏览器直跳百度链接。

### 9.3 转存失败

如果下面命令本身失败：

```bash
./BaiduPCS-Go transfer 分享链接 提取码
```

说明问题在 `BaiduPCS-Go` 本体，不在网页层。

### 9.4 路径中有括号或空格

新版后端会做 shell 参数转义，像：

```text
/韩版地下城修复版(Win)
```

这种路径也应该能正常处理。

## 10. 迁移建议

迁移时建议不要带上这些运行期垃圾文件：

- `server.log`
- `uploads/*`
- `web-downloads/*`

这样迁移包更干净，也更小。
