# 测试

执行 `npm test` 运行独立测试进程和内存 PGlite。没有测试数据库时，依赖真实 PostgreSQL 的用例会显式跳过。可用 `npm test -- tests/community-safety.test.ts` 单独运行一份测试。

## 完整验收

1. 启动专用 PostgreSQL 16 实例，仅监听 `127.0.0.1:55648`。设置独立随机密码，禁止复用业务实例。该端口是双库恢复测试的隔离检查条件。
2. 在当前进程设置 `TEST_PG_ADMIN_URL` 为该实例的 postgres 管理库连接串，需要建库、建角色权限。不要在命令历史、截图或日志中保留口令。
3. 依次运行 `npm test`、`npm run test:pg`、`npm run build` 和 `npm audit`。测试运行器默认开启重定向，生成一次性密钥。PostgreSQL 跑批器为每份测试建立独立库并清理本次创建的库。
4. 两套结果分别看失败、取消、跳过数。PGlite 无法覆盖的并发和行级隔离场景在真实 PostgreSQL 中验收。第三方模型、搜索、核验及投递由测试替身模拟，真实服务须另行验收。
