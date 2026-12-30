export const checkpointInstructions = [
  '任务结果后附 rainbow-memory 控制块，checkpoint 的证据可引用本次真实工具调用 ID。completed 应引用每个实际完成步骤的工具。验收由服务端核对本版来源指定的命令和执行回执，交付正文请完整说明工作产出和阻塞。',
  'checkpoint 格式为 {"completed":[{"step":"已完成的步骤","evidence":"真实调用 ID"}],"remaining":[],"blockers":[],"next":null,"effects":[{"action":"外部操作","status":"confirmed 或 uncertain","evidence":"真实调用 ID"}]}。尚有事项或无法核对，请如实说明。',
].join('\n')
