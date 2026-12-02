# ai-cli

本地 AI 命令行工具。

## 环境要求

| 项目 | 版本 |
|------|------|
| Node.js | >= 20.16.0 |
| 系统 | Linux / macOS |

> ⚠️ 服务器自带 Node 16，**必须先装 Node 20**，否则依赖安装失败。

---

## 部署步骤（CentOS 服务器）

### 1. 安装 Node 20

项目 `assets/` 目录已预置安装包，直接解压：

```bash
mkdir -p ~/node20
tar -xJf assets/node-v20.20.1-linux-x64-glibc-217.tar.xz -C ~/node20 --strip-components=1

echo 'export PATH=$HOME/node20/bin:$PATH' >> ~/.bashrc
source ~/.bashrc

node -v  # 应输出 v20.20.1
```

### 2. 配置 npm 镜像（内网）

```bash
npm config set registry https://npm.api.ops.qihoo.net
npm config set prefer-offline true
npm config set strict-ssl false
```

### 3. 安装依赖

```bash
cd ~/agent_biz
rm -rf node_modules dist   # 清理旧版本残留
npm ci --omit=dev
```

### 4. 构建 & 运行

```bash
npm run build        # 构建产物: dist/cli.js
npm link
ai   # 任意目录直接调用
```


---

## 模型配置

**示例：**

```bash
# GLM
ai --add-model glm model=glm-5.2 baseURL=https://llm-api-endpoint.oceanus.qihoo.net/v1 apiKey=sk-Nm_your_key


# 添加豆包
ai --add-model doubao model=doubao-seed-2.1-turbo baseURL=https://llm-api-endpoint.oceanus.qihoo.net/v1 apiKey=sk-Nm_your_key
```

### 管理模型

```bash
ai --list-models    # 列出所有预设（别名: --models / --model-list）
ai --use-model <名字>   # 切换到某个预设
ai --rm-model <名字>    # 删除一个预设
ai --set-model <模型名> # 仅修改当前模型名，不换接口
```

### 交互式切换

在 AI 对话中直接输入：

```
/models              # 列出预设
/models <序号|名字>   # 切换预设（立即生效）
```

---

## 思考模式（reasoning_content）

DeepSeek / GLM / 豆包等「思考模式」模型会额外返回思维链 `reasoning_content`。
**只要请求带 tools（本工具默认就带），历史里所有 assistant 轮的 thinking 都必须原样回传**，
否则服务端直接返回：

```
HTTP 400 The `reasoning_content` in the thinking mode must be passed back to the API.
```

本工具的处理：流式/非流式响应里的 `reasoning_content` 一律存入对话历史，并在后续请求里原样回传
（思维链不会显示在界面上）。默认策略是 `auto`，另外提供两个逃生阀：

| 环境变量 | 作用 |
|----------|------|
| `AI_REASONING_PASSTHROUGH=off` | 完全不回传（适用于「带了该字段就报错」的兼容实现） |
| `AI_REASONING_PASSTHROUGH=on`  | 无条件回传（关闭自动降级） |

`auto` 模式下若服务端仍返回 400，会按错误措辞自动纠偏一次（去掉该字段 / 给缺失的 assistant 补空串），
并按「baseURL|model」记住结果，不会反复试错。

回归测试：`npm run test:reasoning`（用本地 mock 服务复现 400，不需真实 API key）。

> 注：构建需要 devDependencies（esbuild / typescript），服务器上 `npm ci --omit=dev` 之后跑不了
> `npm run build`，需改用 `npm ci`。
---

## 微信接入

***因权限问题，Oceanus当前不支持***

支持两种方式：个人微信扫码登录（推荐）。

### 方式一：个人微信（扫码登录）

基于微信官方 ilink 机器人协议，无需服务器、无需内网穿透。

```bash
# 1. 扫码绑定个人微信
ai wx-login
# 用微信扫码确认后，机器人账号即登录

# 2. 授权白名单（未授权用户发消息会回显其 user_id）
ai --wx-allow <ilink_user_id>
```

