@echo off
rem free-model-local 启动器：本地私有免费模型中转服务
cd /d "%~dp0"
node core\packages\standalone\cli.mjs %*
