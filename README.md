# 出口压机的工况诊断与停产检修排程

## 现场资料

assets 列对应机器和部件。packets 的 local 为设备启动段内时标，clocks 记录相对班组时刻的偏移范围。mode 的 shift 区分空转与带载，时段左闭右开。signals 是合成频带（轴承与夹具）及班组认可的合格校验规则，负荷与部件才是归属依据。stores 的 reserve 只是待匹配预留，taken 是实物已领。

signals 的 minRpm、maxRpm 与 peakLimit 仅用于已确定带载的相容样本。能兼容的部件也受 stops 的实际可停时段约束，领件时由库房提交 taken。

## 本地终端

使用 Node.js 24，所有设备、工位及订单标识均为合成数据。启动将监听回环地址的临时端口，并输出含 port 的 JSON。需要固定本地端口时使用第二个参数。多个终端可以分别启动，可从下列现场资料拆分出各自所需的数据流。

    node tools/station.mjs inputs.json
    npm test

本地通讯使用 TCP 和逐行 UTF-8 JSON。按流名读取的请求包含 op=read、stream、cursor、size。游标是从 0 开始的数组位置，页长取 1 至 100。替身回复 kind=page、stream、next、end、records。一页读取未推进其他连接，游标不是业务时间。

送入替身的指令包含 op=submit、id 和 data。终端把收到的内容写到自己的标准输出，并回 kind=receipt 及原 id。收讫仅表示消息抵达终端，业务行为及设备结果由对应来件证明。
