import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { isPoolTier, syncPoolCategoryFiles } from "../core/poolFiles.js";
import { shortHash } from "../core/simhash.js";
import type { RadarStore } from "../core/store.js";
import type { ProviderType, Stage } from "../core/types.js";
import {
  callLlmEmbedding,
  callLlmText,
  cosineSimilarity,
  fetchLlmModels,
  localizeActiveCardsToEnglish,
  processQueue,
  resolveLlmConfig,
  verifyLlmConnection,
} from "../pipeline/llmScorer.js";
import {
  checkBossEgoLiteHealth,
  enrichBossCardDetail,
  isBossDescriptionTruncated,
  isBossProviderId,
  performBossAction,
  type BossInteractiveAction,
} from "../providers/bossEgoLite.js";
import { checkUpworkEgoLiteHealth } from "../providers/upworkEgoLite.js";
import {
  draftApplicationEmail,
  listResumeAttachments,
  sendOrSaveApplicationEmail,
} from "../research/emailService.js";
import type { ProviderInstaller } from "../providers/installer.js";
import type { ProviderRunner } from "../providers/runner.js";
import type { PostPoolResearchWorker } from "../research/searchWorker.js";
import type { TelegramHitlBot } from "../telegram/bot.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 16 * 1024 * 1024) throw new Error("Payload exceeds 16 MB limit");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

export interface ServerDeps {
  store: RadarStore;
  installer: ProviderInstaller;
  runner: ProviderRunner;
  researchWorker: PostPoolResearchWorker;
  telegram: TelegramHitlBot;
}

export function createRadarServer(deps: ServerDeps): http.Server {
  const { store, installer, runner, researchWorker, telegram } = deps;
  const sseClients = new Set<http.ServerResponse>();

  const broadcast = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  store.on("activity", (ev) => broadcast("activity", ev));
  store.on("record_changed", (rec) => {
    try {
      syncPoolCategoryFiles(store, store.paths.poolDir);
    } catch {
      // Non-fatal mirror sync
    }
    broadcast("record_changed", {
      id: rec.frontmatter.id,
      stage: rec.frontmatter.stage,
      status: rec.frontmatter.status,
      counts: store.getStageCounts(),
    });
  });

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    if (method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "content-type",
      });
      res.end();
      return;
    }

    try {
      // ---- SSE Live Stream ----
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "access-control-allow-origin": "*",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      // ---- Full State Snapshot ----
      if (method === "GET" && pathname === "/api/state") {
        const llmCfg = resolveLlmConfig();
        sendJson(res, 200, {
          counts: store.getStageCounts(),
          opportunities: store.listAll().map((r) => ({
            ...r.frontmatter,
            sections: r.sections,
            filePath: r.filePath,
          })),
          providers_config: store.config.loadProvidersConfig().providers,
          provider_state: store.getProviderState(),
          reject_rules_count: store.getRejectRules().length,
          activity: store.getRecentActivity(100),
          runtime: {
            data_dir: store.paths.dataDir,
            storage_mode: "file+memory (zero database)",
            llm_mode: llmCfg.provider === "none" ? "heuristic_fallback" : `${llmCfg.provider}:${llmCfg.model}`,
            llm_base_url: llmCfg.baseUrl ?? null,
            llm_model: llmCfg.model ?? null,
            llm_embedding_model: llmCfg.embeddingModel ?? null,
            telegram_enabled: telegram.isConfigured(),
            smtp_configured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
            resume_attachments: listResumeAttachments(store),
            research_queue: researchWorker.getQueueStatus(),
            company_cache_stats: researchWorker.companyCache.getStats(),
            pool_dir: store.paths.poolDir,
          },
        });
        return;
      }

      // ---- List Opportunities ----
      if (method === "GET" && pathname === "/api/opportunities") {
        const stage = reqUrl.searchParams.get("stage") as Stage | null;
        const list = stage ? store.listByStage(stage) : store.listAll();
        sendJson(res, 200, {
          opportunities: list.map((r) => ({
            ...r.frontmatter,
            sections: r.sections,
            filePath: r.filePath,
          })),
        });
        return;
      }

      // ---- Get Single Opportunity (with raw markdown) ----
      const singleMatch = pathname.match(/^\/api\/opportunities\/([^/]+)$/);
      if (method === "GET" && singleMatch) {
        const rec = store.get(decodeURIComponent(singleMatch[1]!));
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        sendJson(res, 200, {
          ...rec.frontmatter,
          sections: rec.sections,
          filePath: rec.filePath,
          rawMarkdown: rec.rawMarkdown,
        });
        return;
      }

      // ---- Add Manual Opportunity / News / URL Lead ----
      if (method === "POST" && pathname === "/api/opportunities/manual") {
        const body = await readJsonBody(req);
        const company = String(body.company ?? "").trim();
        const title = String(body.title ?? "").trim();
        if (!company || !title) {
          return sendJson(res, 400, { error: "company and title are required" });
        }
        const outcome = store.ingestLead({
          provider: "manual",
          rule_id: "manual_web_input",
          track: String(body.track ?? "active_job_search"),
          priority: (body.priority as "high" | "normal" | "low" | "watchlist_override") ?? "high",
          source_job_id: `manual:${shortHash(`${company}:${title}:${Date.now()}`, 10)}`,
          company,
          title,
          city: String(body.city ?? "unspecified"),
          salary: String(body.salary ?? ""),
          url: String(body.url ?? ""),
          description: String(body.description ?? ""),
          tags: Array.isArray(body.tags) ? body.tags.map(String) : ["manual"],
        });

        let queueReport = null;
        if (body.auto_evaluate !== false && outcome.opportunity) {
          queueReport = await processQueue(store, {
            resolveCompanyTier: (rec) => researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
            onPromotedToKanban: async (rec) => {
              researchWorker.enqueueAutoResearch(rec.frontmatter.id);
              await telegram.sendKanbanCard(rec);
            },
          });
        }
        const updated = outcome.opportunity ? store.get(outcome.opportunity.frontmatter.id) : undefined;
        sendJson(res, 200, { outcome, opportunity: updated?.frontmatter, queueReport });
        return;
      }

      // ---- Upload & Import CSV into data/inputs/csv/ ----
      if (method === "POST" && pathname === "/api/opportunities/import-csv") {
        const body = await readJsonBody(req);
        const filenameRaw = String(body.filename ?? `upload_${Date.now()}.csv`);
        const safeName = filenameRaw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^(?!.*\.csv$)(.*)$/i, "$1.csv");
        const csvText = String(body.csv_text ?? "");
        if (!csvText.trim()) return sendJson(res, 400, { error: "csv_text is required" });

        const targetPath = path.join(store.paths.csvInputDir, safeName);
        fs.mkdirSync(store.paths.csvInputDir, { recursive: true });
        fs.writeFileSync(targetPath, csvText, "utf8");

        const ruleResults = await runner.runProvider("csv_import");
        const queueReport = await processQueue(store, {
          resolveCompanyTier: (rec) => researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
          onPromotedToKanban: async (rec) => {
            researchWorker.enqueueAutoResearch(rec.frontmatter.id);
            await telegram.sendKanbanCard(rec);
          },
        });
        sendJson(res, 200, { filename: safeName, saved_to: targetPath, ruleResults, queueReport });
        return;
      }

      // ---- Human Triage Actions on an Opportunity ----
      const actionMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/action$/);
      if (method === "POST" && actionMatch) {
        const id = decodeURIComponent(actionMatch[1]!);
        const body = await readJsonBody(req);
        const action = String(body.action ?? "");
        const syncResearch = Boolean(body.sync_research);

        let updated;
        if (action === "pool") {
          updated = store.moveToPool(id, "web_ui");
          if (syncResearch) {
            updated = await researchWorker.researchById(id);
          } else {
            void researchWorker.researchById(id).catch(() => {});
          }
        } else if (action === "watch") {
          updated = store.markWatching(id, "web_ui");
          const co = researchWorker.companyCache.lookupForOpportunity(updated);
          if (co && body.apply_to_company !== false) {
            researchWorker.companyCache.setCompanyTier(co.frontmatter.company_key, "target", "人工标为重点暂存");
          }
        } else if (action === "set_tier") {
          const tier = body.tier;
          if (!isPoolTier(tier)) {
            return sendJson(res, 400, { error: "Invalid tier; expected target|warmup|normal|avoid" });
          }
          updated = store.markPoolTier(id, tier, "web_ui");
          if (body.apply_to_company !== false) {
            const co = researchWorker.companyCache.lookupForOpportunity(updated);
            if (co) {
              researchWorker.companyCache.setCompanyTier(
                co.frontmatter.company_key,
                tier,
                `由卡片 ${id} 同步人工分层`,
              );
              // Propagate company-level tier to sibling 02_kanban cards for consistency
              for (const sibling of store.listByStage("02_kanban")) {
                if (sibling.frontmatter.id === id) continue;
                const sibCo = researchWorker.companyCache.lookupForOpportunity(sibling);
                if (sibCo?.frontmatter.company_key === co.frontmatter.company_key) {
                  store.markPoolTier(sibling.frontmatter.id, tier, "company_tier_sync");
                }
              }
            }
          }
        } else if (action === "promote_kanban") {
          updated = store.promoteToKanban(id, "web_ui");
        } else if (action === "drop") {
          updated = store.dropOpportunity(id, String(body.reason ?? "dropped_in_web_ui"), "web_ui");
        } else if (action === "reject") {
          const targetRec = store.get(id);
          const coTier = targetRec ? researchWorker.companyCache.getTierForOpportunity(targetRec)?.tier : undefined;
          const isProtected = coTier === "target" || targetRec?.frontmatter.pool_tier === "target";
          updated = store.rejectOpportunity(id, {
            blockCompany: Boolean(body.block_company),
            protectCompany: isProtected,
            reason: body.reason ? String(body.reason) : undefined,
            actor: "web_ui",
          });
        } else if (action === "mute_company") {
          updated = store.muteCompany(id, "web_ui");
        } else if (action === "restore") {
          const target = (body.target_stage as Stage) ?? "02_kanban";
          updated = store.restoreOpportunity(id, target, "web_ui");
        } else if (action === "rerun_research") {
          updated = store.moveToPool(id, "web_ui");
          if (syncResearch) {
            updated = await researchWorker.researchById(id);
          } else {
            void researchWorker.researchById(id).catch(() => {});
          }
        } else {
          return sendJson(res, 400, { error: `Unknown action: ${action}` });
        }

        sendJson(res, 200, {
          opportunity: {
            ...updated.frontmatter,
            sections: updated.sections,
            filePath: updated.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Multi-Turn Conversation Message (Boss / Web / AI Assistant) ----
      const msgMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/messages$/);
      if (method === "POST" && msgMatch) {
        const id = decodeURIComponent(msgMatch[1]!);
        const body = await readJsonBody(req);
        const content = String(body.content ?? "").trim();
        if (!content) return sendJson(res, 400, { error: "content is required" });

        const role = (body.role as "me" | "recruiter" | "assistant" | "system") ?? "me";
        const channel = (body.channel as "boss" | "web" | "telegram" | "research") ?? "web";
        const askAi = Boolean(body.ask_ai) || /^(\/ai|\/查|\/回复)/i.test(content);
        const autoPromote = body.auto_promote !== false;

        let { record } = store.appendConversationMessage(id, { role, channel, content });

        // If user sends a message on a pending card, move it into active follow-up pool & start research if not done
        if (autoPromote && (record.frontmatter.stage === "01_queue" || record.frontmatter.stage === "02_kanban")) {
          record = store.moveToPool(id, "web_chat");
          void researchWorker.researchById(id).catch(() => {});
        }

        // Optional AI assistant turn (draft Boss reply or answer question using JD + dossier + CV + chat history)
        if (askAi) {
          const cv = store.config.loadCv();
          const historyText = record.sections.conversation
            .slice(-10)
            .map((m) => `[${m.role}/${m.channel}]: ${m.content}`)
            .join("\n");
          const systemPrompt =
            "You are a concise, sharp career & Boss Zhipin communication assistant. Reply in natural Chinese (keeping English tech terms). If the user asks to draft a reply to HR/recruiter, output a direct, polite, high-signal message they can send immediately. If they ask a question about the role/company, answer concretely from the JD, verified dossier, and candidate CV without inventing unverified facts.";
          const userPrompt = [
            `Company: ${record.frontmatter.company} | Role: ${record.frontmatter.title} | City: ${record.frontmatter.city} | Salary: ${record.frontmatter.salary || "未标明"}`,
            `JD:\n${record.sections.description.slice(0, 2200)}`,
            `Background Dossier:\n${record.sections.dossier.slice(0, 1800)}`,
            `Candidate CV:\n${cv.slice(0, 1400)}`,
            `Conversation History:\n${historyText}`,
          ].join("\n\n");

          const reply = await callLlmText(systemPrompt, userPrompt, { timeoutMs: 45_000 }).catch(
            () => null,
          );
          const aiText =
            reply?.trim() ||
            "已记录你的消息（暂未获取到 LLM 回复，请检查 API Key 或点击「联网查背景」）。";
          record = store.appendConversationMessage(id, {
            role: "assistant",
            channel: "web",
            content: aiText,
          }).record;
        }

        const latest = store.get(id) ?? record;
        sendJson(res, 200, {
          opportunity: {
            ...latest.frontmatter,
            sections: latest.sections,
            filePath: latest.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Serve Uploaded Chat Images ----
      const chatImgMatch = pathname.match(/^\/api\/uploads\/chat\/([^/]+)$/);
      if (method === "GET" && chatImgMatch) {
        const safeName = path.basename(decodeURIComponent(chatImgMatch[1]!));
        const imgDir = path.join(store.paths.dataDir, "uploads", "chat");
        const imgPath = path.resolve(imgDir, safeName);
        if (!imgPath.startsWith(imgDir) || !fs.existsSync(imgPath)) {
          return sendJson(res, 404, { error: "Image not found" });
        }
        const ext = path.extname(imgPath).toLowerCase();
        res.writeHead(200, {
          "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
          "cache-control": "public, max-age=86400",
        });
        fs.createReadStream(imgPath).pipe(res);
        return;
      }

      // ---- Upload & Send Image in Chat (0ms optimistic + async Boss Ego Lite upload + DOM self-check) ----
      const sendImageMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/send-image$/);
      if (method === "POST" && sendImageMatch) {
        const id = decodeURIComponent(sendImageMatch[1]!);
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        const body = await readJsonBody(req);
        const rawName = String(body.filename ?? "image.png").trim() || "image.png";
        const contentB64 = String(body.content_base64 ?? "").trim();
        if (!contentB64) return sendJson(res, 400, { error: "content_base64 is required" });

        const extRaw = path.extname(rawName).toLowerCase();
        const ext = [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(extRaw) ? extRaw : ".png";
        const buf = Buffer.from(contentB64, "base64");
        if (buf.length === 0) return sendJson(res, 400, { error: "Empty image payload" });

        const uploadDir = path.join(store.paths.dataDir, "uploads", "chat");
        fs.mkdirSync(uploadDir, { recursive: true });
        const savedName = `${Date.now()}_${shortHash(`${id}:${rawName}:${buf.length}`, 8)}${ext}`;
        const absPath = path.join(uploadDir, savedName);
        fs.writeFileSync(absPath, buf);
        const publicUrl = `/api/uploads/chat/${encodeURIComponent(savedName)}`;

        const isBoss = isBossProviderId(rec.frontmatter.provider) || rec.frontmatter.providers.some(isBossProviderId);
        const appended = store.appendConversationMessage(id, {
          role: "me",
          channel: isBoss ? "boss" : "web",
          content: "[图片]",
          image_url: publicUrl,
          image_path: absPath,
          delivery: isBoss ? "pending" : "delivered",
        });

        if (isBoss) {
          const msgId = appended.message.id;
          void performBossAction(store, id, "send_image", absPath, { skipOptimisticAppend: true })
            .then((resAction) => {
              store.updateConversationMessageDelivery(
                id,
                msgId,
                resAction.ok && resAction.verified !== false ? "delivered" : "failed",
                resAction.ok && resAction.verified !== false ? undefined : resAction.message,
              );
            })
            .catch((err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              store.updateConversationMessageDelivery(id, msgId, "failed", errMsg);
              store.emitActivity({
                type: "system",
                opportunity_id: id,
                provider: "boss_ego_lite",
                message: `后台图片发送校验未通过: ${errMsg.slice(0, 140)}`,
              });
            });
        }

        const latest = store.get(id)!;
        sendJson(res, 200, {
          ok: true,
          queued: isBoss,
          message_id: appended.message.id,
          image_url: publicUrl,
          opportunity: {
            ...latest.frontmatter,
            sections: latest.sections,
            filePath: latest.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Boss Interactive Quick Actions (optimistic async by default + background DOM self-check) ----
      const bossActionMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/boss-action$/);
      if (method === "POST" && bossActionMatch) {
        const id = decodeURIComponent(bossActionMatch[1]!);
        const body = await readJsonBody(req);
        const action = String(body.action ?? "") as BossInteractiveAction;
        if (!["greet", "send_message", "send_image", "send_resume", "exchange_wechat", "sync_chat"].includes(action)) {
          return sendJson(res, 400, { error: `Unsupported boss action: ${action}` });
        }
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });

        const message = body.message !== undefined ? String(body.message).trim() : undefined;
        if (action === "send_message" && !message) {
          return sendJson(res, 400, { error: "Message cannot be empty" });
        }

        const isAsync = body.async !== false;
        if (!isAsync) {
          const result = await performBossAction(store, id, action, message);
          const latest = store.get(id)!;
          sendJson(res, 200, {
            ...result,
            opportunity: {
              ...latest.frontmatter,
              sections: latest.sections,
              filePath: latest.filePath,
            },
            counts: store.getStageCounts(),
          });
          return;
        }

        // Optimistic write right away (<5ms) so frontend never blocks
        let pendingMsgId: string | undefined;
        const meta = { ...(rec.frontmatter.boss_meta ?? {}) };
        if (action === "send_message" || action === "greet") {
          meta.greeted = true;
          rec.frontmatter.boss_meta = meta;
          store.saveRecord(rec);
          const appended = store.appendConversationMessage(id, {
            role: "me",
            channel: "boss",
            content: message || "【Boss打招呼】发起沟通",
            delivery: "pending",
          });
          pendingMsgId = appended.message.id;
        } else if (action === "send_resume") {
          meta.applied = true;
          rec.frontmatter.boss_meta = meta;
          store.saveRecord(rec);
          const appended = store.appendConversationMessage(id, {
            role: "me",
            channel: "boss",
            content: "【简历卡片】已发送我的附件资料",
            delivery: "pending",
          });
          pendingMsgId = appended.message.id;
        } else if (action === "exchange_wechat") {
          meta.wechat_requested = true;
          rec.frontmatter.boss_meta = meta;
          store.saveRecord(rec);
          const appended = store.appendConversationMessage(id, {
            role: "me",
            channel: "boss",
            content: "【微信交换】已发起交换微信请求，等待对方同意",
            delivery: "pending",
          });
          pendingMsgId = appended.message.id;
        } else if (action === "send_image" && body.retry_message_id) {
          pendingMsgId = String(body.retry_message_id);
          store.updateConversationMessageDelivery(id, pendingMsgId, "pending");
        }

        // Background serialized execution via Ego Lite with DOM self-check -> green/red dot update via SSE
        void performBossAction(store, id, action, message, { skipOptimisticAppend: true })
          .then((resAction) => {
            if (pendingMsgId) {
              store.updateConversationMessageDelivery(
                id,
                pendingMsgId,
                resAction.ok && resAction.verified !== false ? "delivered" : "failed",
                resAction.ok && resAction.verified !== false ? undefined : resAction.message,
              );
            }
          })
          .catch((err) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            // Roll back optimistic state flags & record live Boss restriction so UI greys out accurately
            const cur = store.get(id);
            if (cur) {
              const m = { ...(cur.frontmatter.boss_meta ?? {}) };
              if (action === "send_resume") {
                m.applied = false;
                if (/不允许发简历|双方回复|尚未回复/.test(errMsg)) {
                  m.can_send_resume = false;
                  m.resume_disabled_reason = errMsg.replace(/^BOSS 当前不允许发简历/, "").replace(/^[（(]|[）)]$/g, "") || "双方回复后可用";
                }
              } else if (action === "exchange_wechat") {
                m.wechat_requested = false;
                if (/不可交换微信|双方回复|尚未回复/.test(errMsg)) {
                  m.can_exchange_wechat = false;
                  m.wechat_disabled_reason = errMsg.replace(/^BOSS 当前不可交换微信/, "").replace(/^[（(]|[）)]$/g, "") || "双方回复后可用";
                }
              }
              cur.frontmatter.boss_meta = m;
              store.saveRecord(cur);
            }
            if (pendingMsgId) {
              store.updateConversationMessageDelivery(id, pendingMsgId, "failed", errMsg);
            }
            store.emitActivity({
              type: "system",
              opportunity_id: id,
              provider: "boss_ego_lite",
              message: `后台发送校验未通过 [${action}]: ${errMsg.slice(0, 140)}`,
            });
          });

        const latest = store.get(id)!;
        sendJson(res, 200, {
          ok: true,
          queued: true,
          message_id: pendingMsgId,
          message: "已入队后台发送",
          opportunity: {
            ...latest.frontmatter,
            sections: latest.sections,
            filePath: latest.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Draft Reply into Bottom Input Box (Boss / General Chat) ----
      const draftReplyMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/draft-reply$/);
      if (method === "POST" && draftReplyMatch) {
        const id = decodeURIComponent(draftReplyMatch[1]!);
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        const body = await readJsonBody(req);
        const instruction = String(body.instruction ?? "").trim();
        const cv = store.config.loadCv();
        const history = rec.sections.conversation
          .slice(-8)
          .map((m) => `[${m.role}/${m.channel}]: ${m.content}`)
          .join("\n");
        const llmOut = await callLlmText(
          "Draft a concise, polite, high-signal Chinese message (1-3 sentences, no quotes) for the candidate to send directly on Boss Zhipin or in chat, referencing their concrete background from cv.md and addressing the role/recruiter context.",
          `Company: ${rec.frontmatter.company} | Role: ${rec.frontmatter.title}\nJD:\n${rec.sections.description.slice(0, 1500)}\nDossier:\n${rec.sections.dossier.slice(0, 800)}\nCV:\n${cv.slice(0, 1200)}\nHistory:\n${history}\nUser instruction: ${instruction || "Write a high-signal opener / follow-up"}`,
          { timeoutMs: 45_000 },
        ).catch(() => null);
        const draftText =
          llmOut?.trim() ||
          `您好，看到贵司「${rec.frontmatter.title}」岗位与我过往在 AI Agent 运行时和工程架构上的落地经验非常契合，期待有机会进一步沟通详细职责与团队情况。`;
        sendJson(res, 200, { draft: draftText });
        return;
      }

      // ---- Official JD Email Draft & Send (with automatic resume attachment) ----
      const emailDraftMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/email\/draft$/);
      if (method === "POST" && emailDraftMatch) {
        const id = decodeURIComponent(emailDraftMatch[1]!);
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        const body = await readJsonBody(req);
        const drafted = await draftApplicationEmail(
          store,
          rec,
          body.instruction ? String(body.instruction) : undefined,
        );
        sendJson(res, 200, drafted);
        return;
      }

      const emailSendMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/email\/send$/);
      if (method === "POST" && emailSendMatch) {
        const id = decodeURIComponent(emailSendMatch[1]!);
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        const body = await readJsonBody(req);
        const emailRes = await sendOrSaveApplicationEmail(store, rec, {
          to: String(body.to ?? ""),
          subject: String(body.subject ?? ""),
          body: String(body.body ?? ""),
        });
        const latest = store.get(id)!;
        sendJson(res, 200, {
          ...emailRes,
          opportunity: {
            ...latest.frontmatter,
            sections: latest.sections,
            filePath: latest.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Resume Attachments Management (profile/) ----
      if (method === "GET" && pathname === "/api/profile/resume-files") {
        sendJson(res, 200, { files: listResumeAttachments(store) });
        return;
      }

      if (method === "POST" && pathname === "/api/profile/upload-resume") {
        const body = await readJsonBody(req);
        const filenameRaw = String(body.filename ?? "resume.pdf");
        const safeName = filenameRaw.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_");
        const contentB64 = String(body.content_base64 ?? "");
        if (!contentB64) return sendJson(res, 400, { error: "content_base64 is required" });
        const buf = Buffer.from(contentB64, "base64");
        const target = path.join(store.paths.profileDir, safeName);
        fs.mkdirSync(store.paths.profileDir, { recursive: true });
        fs.writeFileSync(target, buf);
        sendJson(res, 200, { ok: true, filename: safeName, files: listResumeAttachments(store) });
        return;
      }

      // ---- LLM Diagnostics: Model Catalog / Connection Verify / Embedding Semantic Rank ----
      if (method === "GET" && pathname === "/api/llm/models") {
        const catalog = await fetchLlmModels();
        sendJson(res, catalog.ok ? 200 : 502, catalog);
        return;
      }

      if ((method === "GET" || method === "POST") && pathname === "/api/llm/verify") {
        const report = await verifyLlmConnection();
        sendJson(res, report.ok ? 200 : 502, report);
        return;
      }

      if (method === "POST" && pathname === "/api/opportunities/localize-en") {
        const body = await readJsonBody(req);
        const summary = await localizeActiveCardsToEnglish(store, { force: Boolean(body.force) });
        sendJson(res, 200, { ok: true, ...summary, counts: store.getStageCounts() });
        return;
      }

      if (method === "POST" && pathname === "/api/opportunities/semantic-rank") {
        const body = await readJsonBody(req);
        const query = String(body.query ?? "").trim() || store.config.loadCv().slice(0, 1500);
        const limit = Math.max(1, Math.min(20, Number(body.limit ?? 8)));
        const candidates = [
          ...store.listByStage("02_kanban"),
          ...store.listByStage("03_pool"),
          ...store.listByStage("04_dossiers"),
        ].slice(0, 24);
        if (candidates.length === 0) {
          sendJson(res, 200, { ok: true, results: [] });
          return;
        }
        const texts = [
          query.slice(0, 1500),
          ...candidates.map(
            (c) =>
              `${c.frontmatter.company} | ${c.frontmatter.title} | ${c.frontmatter.city}\n${c.sections.description.slice(0, 800)}`,
          ),
        ];
        const vecs = await callLlmEmbedding(texts);
        if (!vecs || vecs.length < texts.length) {
          return sendJson(res, 502, { ok: false, error: "Embedding API unavailable or returned incomplete vectors" });
        }
        const queryVec = vecs[0]!;
        const ranked = candidates
          .map((c, idx) => ({
            id: c.frontmatter.id,
            company: c.frontmatter.company,
            title: c.frontmatter.title,
            stage: c.frontmatter.stage,
            fit_score: c.frontmatter.fit_score,
            similarity: Number(cosineSimilarity(queryVec, vecs[idx + 1] ?? []).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, limit);
        sendJson(res, 200, {
          ok: true,
          embedding_model: resolveLlmConfig().embeddingModel,
          results: ranked,
        });
        return;
      }

      // ---- Trigger Full Boss JD Refresh (Ego Lite detail view) ----
      const refreshJdMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/refresh-jd$/);
      if (method === "POST" && refreshJdMatch) {
        const id = decodeURIComponent(refreshJdMatch[1]!);
        const body = await readJsonBody(req);
        const result = await enrichBossCardDetail(store, id, {
          bypassDailyCap: Boolean(body.force),
        });
        const latest = store.get(id);
        sendJson(res, result.ok ? 200 : 400, {
          ...result,
          opportunity: latest
            ? { ...latest.frontmatter, sections: latest.sections, filePath: latest.filePath }
            : undefined,
        });
        return;
      }

      // ---- Trigger Background Research In-Place or Move to Pool ----
      const researchMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/research$/);
      if (method === "POST" && researchMatch) {
        const id = decodeURIComponent(researchMatch[1]!);
        const rec = store.get(id);
        if (!rec) return sendJson(res, 404, { error: "Opportunity not found" });
        const body = await readJsonBody(req);
        const inPlace = Boolean(body.in_place);
        const force = Boolean(body.force);
        if (!inPlace && (rec.frontmatter.stage === "01_queue" || rec.frontmatter.stage === "02_kanban")) {
          store.moveToPool(id, "web_ui");
        } else {
          rec.frontmatter.research_status = "pending";
          store.saveRecord(rec);
        }
        const researchOpts = { moveToDossiers: !inPlace, silent: inPlace, force };
        const updated = body.sync
          ? await researchWorker.researchById(id, researchOpts)
          : (void researchWorker.researchById(id, researchOpts).catch(() => {}), store.get(id)!);
        sendJson(res, 200, {
          opportunity: {
            ...updated.frontmatter,
            sections: updated.sections,
            filePath: updated.filePath,
          },
          counts: store.getStageCounts(),
        });
        return;
      }

      // ---- Update Human Notes / Tags / Priority ----
      const notesMatch = pathname.match(/^\/api\/opportunities\/([^/]+)\/notes$/);
      if (method === "PATCH" && notesMatch) {
        const id = decodeURIComponent(notesMatch[1]!);
        const body = await readJsonBody(req);
        const updated = store.updateHumanNotes(id, {
          human_notes: body.human_notes !== undefined ? String(body.human_notes) : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          priority: body.priority as "high" | "normal" | "low" | "watchlist_override" | undefined,
        });
        sendJson(res, 200, {
          opportunity: {
            ...updated.frontmatter,
            sections: updated.sections,
            filePath: updated.filePath,
          },
        });
        return;
      }

      // ---- Process Queue (Hard Filter + LLM Score + Async Auto-Research) ----
      if (method === "POST" && pathname === "/api/pipeline/process-queue") {
        const report = await processQueue(store, {
          resolveCompanyTier: (rec) => researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
          onPromotedToKanban: async (rec) => {
            researchWorker.enqueueAutoResearch(rec.frontmatter.id);
            await telegram.sendKanbanCard(rec);
          },
        });
        sendJson(res, 200, { report, counts: store.getStageCounts() });
        return;
      }

      const companyTierMatch = pathname.match(/^\/api\/companies\/([^/]+)\/tier$/);
      if (method === "POST" && companyTierMatch) {
        const key = decodeURIComponent(companyTierMatch[1]!);
        const body = await readJsonBody(req);
        if (!isPoolTier(body.tier)) {
          return sendJson(res, 400, { error: "Invalid tier; expected target|warmup|normal|avoid" });
        }
        const updatedCo = researchWorker.companyCache.setCompanyTier(
          key,
          body.tier,
          body.reason ? String(body.reason) : undefined,
        );
        if (!updatedCo) return sendJson(res, 404, { error: "Company not found in cache" });
        // Sync sibling cards in 02_kanban
        let syncedCards = 0;
        for (const card of store.listByStage("02_kanban")) {
          const hit = researchWorker.companyCache.lookupForOpportunity(card);
          if (hit?.frontmatter.company_key === updatedCo.frontmatter.company_key) {
            store.markPoolTier(card.frontmatter.id, body.tier, "company_tier_sync");
            syncedCards += 1;
          }
        }
        const poolCounts = syncPoolCategoryFiles(store, store.paths.poolDir);
        sendJson(res, 200, { ok: true, company: updatedCo.frontmatter, synced_cards: syncedCards, pool_counts: poolCounts });
        return;
      }

      if (method === "POST" && pathname === "/api/companies/sync-pool-tiers") {
        const body = await readJsonBody(req);
        const tierRes = researchWorker.companyCache.backfillPoolTiers(store, {
          force: Boolean(body.force),
        });
        const poolCounts = syncPoolCategoryFiles(store, store.paths.poolDir);
        sendJson(res, 200, { ok: true, ...tierRes, pool_counts: poolCounts, pool_dir: store.paths.poolDir });
        return;
      }

      // ---- Local Incremental Company Research Cache (`data/companies/`) ----
      if (method === "GET" && pathname === "/api/companies") {
        sendJson(res, 200, {
          stats: researchWorker.companyCache.getStats(),
          companies: researchWorker.companyCache.listAll().map((c) => ({
            ...c.frontmatter,
            filename: c.filename,
            filePath: c.filePath,
            history: c.history,
          })),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/companies/seed-cache") {
        const seeded = researchWorker.companyCache.seedFromExistingCards(store);
        sendJson(res, 200, { ok: true, ...seeded });
        return;
      }

      // ---- Backfill Auto Company Research (DashScope Web Search, async in place) ----
      if (method === "POST" && pathname === "/api/pipeline/backfill-research") {
        const body = await readJsonBody(req);
        const queuedIds = researchWorker.backfillUnresearched({
          sourceKind: body.source_kind ? String(body.source_kind) : undefined,
          limit: body.limit ? Number(body.limit) : undefined,
          force: Boolean(body.force),
        });
        sendJson(res, 200, {
          ok: true,
          queued_count: queuedIds.length,
          queued_ids: queuedIds,
          queue: researchWorker.getQueueStatus(),
        });
        return;
      }

      // ---- Backfill Truncated Boss JDs (Ego Lite detail view) ----
      if (method === "POST" && pathname === "/api/pipeline/backfill-boss-jd") {
        const body = await readJsonBody(req);
        const force = Boolean(body.force);
        const limit = Math.max(1, Math.min(30, Number(body.limit ?? 20)));
        const targets = store
          .listByStage("02_kanban")
          .filter(
            (r) =>
              isBossProviderId(r.frontmatter.provider) &&
              Boolean(r.frontmatter.url || r.frontmatter.boss_meta?.job_id) &&
              (force ||
                !r.frontmatter.tags.includes("boss:full_jd") ||
                isBossDescriptionTruncated(r.sections.description)),
          )
          .slice(0, limit);
        const results: Array<{ id: string; company: string; title: string; ok: boolean; message: string }> = [];
        for (const t of targets) {
          const resDetail = await enrichBossCardDetail(store, t.frontmatter.id, {
            bypassDailyCap: Boolean(body.bypass_daily_cap),
          });
          results.push({
            id: t.frontmatter.id,
            company: t.frontmatter.company,
            title: t.frontmatter.title,
            ok: resDetail.ok,
            message: resDetail.message,
          });
          if (!resDetail.ok && store.isCircuitOpen("boss_ego_lite")) break;
        }
        sendJson(res, 200, { ok: true, attempted: results.length, results });
        return;
      }

      // ---- Process All Pending Pool Research ----
      if (method === "POST" && pathname === "/api/pipeline/process-pool") {
        const completed = await researchWorker.processPendingPool();
        sendJson(res, 200, { completed, counts: store.getStageCounts() });
        return;
      }

      // ---- Run Provider / Rule / Full Pipeline ----
      if (method === "POST" && pathname === "/api/providers/run") {
        const body = await readJsonBody(req);
        const provider = body.provider as ProviderType | undefined;
        const ruleId = body.rule_id as string | undefined;
        const evalQueue = body.evaluate_queue !== false;
        const isAsync = body.async === true;

        const executeRun = async () => {
          const ruleResults =
            provider && ruleId
              ? [await runner.runRule(provider, ruleId)]
              : provider
                ? await runner.runProvider(provider)
                : await runner.runAllEnabled();
          const queueReport = evalQueue
            ? await processQueue(store, {
                resolveCompanyTier: (rec) => researchWorker.companyCache.getTierForOpportunity(rec)?.tier,
                onPromotedToKanban: async (rec) => {
                  researchWorker.enqueueAutoResearch(rec.frontmatter.id);
                  await telegram.sendKanbanCard(rec);
                },
              })
            : null;
          return { ruleResults, queueReport };
        };

        if (isAsync) {
          void executeRun().catch(() => {});
          sendJson(res, 200, { ok: true, queued: true, ruleResults: [], queueReport: null, counts: store.getStageCounts() });
          return;
        }

        const { ruleResults, queueReport } = await executeRun();
        sendJson(res, 200, { ruleResults, queueReport, counts: store.getStageCounts() });
        return;
      }

      // ---- Boss Ego Lite Runtime Health ----
      if (method === "GET" && pathname === "/api/providers/boss/status") {
        const bossCfg = store.config.loadProvidersConfig().providers.boss_ego_lite;
        const runtime = await checkBossEgoLiteHealth(bossCfg);
        sendJson(res, 200, {
          provider: "boss_ego_lite",
          runtime,
          circuit: store.getProviderState().circuits["boss_ego_lite"] ?? null,
        });
        return;
      }

      // ---- Reset Boss Circuit Breaker ----
      if (method === "POST" && pathname === "/api/providers/boss/reset-circuit") {
        store.resetCircuit("boss_ego_lite");
        store.resetCircuit("boss_agent_cli");
        sendJson(res, 200, { ok: true, provider_state: store.getProviderState() });
        return;
      }

      // ---- Upwork Ego Lite Runtime Health & Circuit Reset ----
      if (method === "GET" && pathname === "/api/providers/upwork/status") {
        const upworkCfg = store.config.loadProvidersConfig().providers.upwork_ego_lite;
        const runtime = await checkUpworkEgoLiteHealth(upworkCfg);
        sendJson(res, 200, {
          provider: "upwork_ego_lite",
          runtime,
          circuit: store.getProviderState().circuits["upwork_ego_lite"] ?? null,
        });
        return;
      }

      if (method === "POST" && pathname === "/api/providers/upwork/reset-circuit") {
        store.resetCircuit("upwork_ego_lite");
        sendJson(res, 200, { ok: true, provider_state: store.getProviderState() });
        return;
      }

      // ---- Retired cURL Import Endpoint (replaced by Ego Lite session) ----
      if (method === "POST" && pathname === "/api/providers/boss/import-curl") {
        sendJson(res, 410, {
          ok: false,
          message: "已停用 boss-agent-cli 与 cURL 导入；现在直接使用 Ego Lite 浏览器的登录态。请在 Ego Lite 中登录 BOSS 直聘即可。",
        });
        return;
      }

      // ---- Open-Source Provider Packages: Health, Install, Register ----
      if (method === "GET" && pathname === "/api/providers/packages") {
        const packages = await installer.checkAllHealth();
        sendJson(res, 200, { packages });
        return;
      }

      const installMatch = pathname.match(/^\/api\/providers\/packages\/([^/]+)\/install$/);
      if (method === "POST" && installMatch) {
        const id = decodeURIComponent(installMatch[1]!);
        const result = await installer.installPackage(id);
        sendJson(res, result.ok ? 200 : 500, result);
        return;
      }

      if (method === "POST" && pathname === "/api/providers/packages/register") {
        const body = await readJsonBody(req);
        const spec = installer.registerPackage(body);
        const installNow = Boolean(body.install_now);
        const installResult = installNow ? await installer.installPackage(spec.id) : undefined;
        sendJson(res, 200, { spec, installResult });
        return;
      }

      // ---- Config & Profile Read/Write ----
      if (method === "GET" && pathname === "/api/config") {
        sendJson(res, 200, {
          providers_yml: store.config.loadProvidersConfigRaw(),
          blocklist_yml: store.config.loadBlocklistRaw(),
          cv_md: store.config.loadCv(),
          rubric_yml: store.config.loadRubricRaw(),
        });
        return;
      }

      if (method === "PUT" && pathname === "/api/config/providers") {
        const body = await readJsonBody(req);
        const validated = store.config.saveProvidersConfigRaw(String(body.yaml ?? ""));
        store.emitActivity({ type: "config", message: "Updated config/providers.yml from Web UI" });
        sendJson(res, 200, { ok: true, providers_config: validated.providers });
        return;
      }

      if (method === "PUT" && pathname === "/api/config/profile") {
        const body = await readJsonBody(req);
        if (body.cv_md !== undefined) store.config.saveCv(String(body.cv_md));
        if (body.rubric_yml !== undefined) store.config.saveRubricRaw(String(body.rubric_yml));
        if (body.blocklist_yml !== undefined) store.config.saveBlocklistRaw(String(body.blocklist_yml));
        store.emitActivity({ type: "config", message: "Updated profile/blocklist configs from Web UI" });
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---- Static Web Frontend (web/dist/) ----
      if (!pathname.startsWith("/api/")) {
        const distDir = store.paths.webDistDir;
        if (fs.existsSync(distDir)) {
          const safeRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
          let filePath = path.resolve(distDir, safeRel);
          if (!filePath.startsWith(distDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
            filePath = path.join(distDir, "index.html");
          }
          if (fs.existsSync(filePath)) {
            const ext = path.extname(filePath);
            res.writeHead(200, { "content-type": MIME_TYPES[ext] ?? "application/octet-stream" });
            fs.createReadStream(filePath).pipe(res);
            return;
          }
        }
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end("Opportunity Radar API running. Build web UI via `npm run build:web`.");
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  return server;
}
