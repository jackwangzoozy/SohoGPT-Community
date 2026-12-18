-- 0030：补上 crawl_cache 的表权限
-- 0029 建表时漏了 GRANT：tenant() 的查询都会先把角色降到 sohobot_app（见 0001_rls.sql），
-- 没有授权就是 permission denied，代码里被 catch 成「缓存读不出来」——功能静默失效，很难查。
-- GRANT 是幂等的，重复执行没有副作用；新库会先跑 0029 再跑这里，结果一样。
GRANT SELECT, INSERT, UPDATE, DELETE ON "crawl_cache" TO sohobot_app;
