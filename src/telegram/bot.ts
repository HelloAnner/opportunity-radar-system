import type { RadarStore } from "../core/store.js";
import type { OpportunityRecord } from "../core/types.js";
import type { PostPoolResearchWorker } from "../research/searchWorker.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export class TelegramHitlBot {
  private readonly token = process.env.TELEGRAM_BOT_TOKEN?.trim() || "";
  private readonly chatId = process.env.TELEGRAM_CHAT_ID?.trim() || "";
  private running = false;
  private offset = 0;

  constructor(
    private readonly store: RadarStore,
    private readonly researchWorker: PostPoolResearchWorker,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.token && this.chatId);
  }

  private async apiCall<T = unknown>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<T | null> {
    if (!this.token) return null;
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok: boolean; result?: T };
    return json.ok ? (json.result ?? null) : null;
  }

  async sendKanbanCard(rec: OpportunityRecord): Promise<void> {
    if (!this.isConfigured()) return;
    const fm = rec.frontmatter;
    const crossBadge =
      fm.providers.length > 1 ? ` · <b>${fm.providers.length} sources</b>` : "";
    const text = [
      `<b>[${fm.fit_score ?? "--"}/100] ${escapeHtml(fm.company)} — ${escapeHtml(fm.title)}</b>`,
      `${escapeHtml(fm.city)} · ${escapeHtml(fm.salary || "Salary TBD")} · <code>${escapeHtml(fm.rule_id)}</code>${crossBadge}`,
      fm.triage_summary ? `\n${escapeHtml(fm.triage_summary)}` : "",
      fm.pros.length ? `\n<b>Pros:</b> ${escapeHtml(fm.pros.join("; "))}` : "",
      fm.red_flags.length ? `<b>Risks:</b> ${escapeHtml(fm.red_flags.join("; "))}` : "",
      fm.url ? `\n<a href="${escapeHtml(fm.url)}">Open original listing</a>` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const sent = await this.apiCall<{ message_id: number }>("sendMessage", {
      chat_id: this.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Follow-Up / Pool", callback_data: `act:pool:${fm.id}` },
            { text: "Watch", callback_data: `act:watch:${fm.id}` },
          ],
          [
            { text: "Drop (90d)", callback_data: `act:drop:${fm.id}` },
            { text: "Mute Co.", callback_data: `act:mute:${fm.id}` },
          ],
        ],
      },
    });

    if (sent?.message_id) {
      rec.frontmatter.tg_msg_id = sent.message_id;
      this.store.saveRecord(rec);
    }
  }

  async sendDossierReply(rec: OpportunityRecord): Promise<void> {
    if (!this.isConfigured()) return;
    const fm = rec.frontmatter;
    const snippet = rec.sections.dossier.slice(0, 3200);
    const text = [
      `<b>Dossier Ready: ${escapeHtml(fm.company)} — ${escapeHtml(fm.title)}</b>`,
      `<i>${fm.research_budget_used?.searches ?? 0} searches · ${fm.research_budget_used?.citations ?? 0} citations · ${fm.research_budget_used?.latency_sec ?? 0}s</i>`,
      "",
      escapeHtml(snippet),
    ].join("\n");

    await this.apiCall("sendMessage", {
      chat_id: this.chatId,
      text,
      parse_mode: "HTML",
      reply_to_message_id: fm.tg_msg_id,
      disable_web_page_preview: true,
    });
  }

  async sendAlert(title: string, detail: string): Promise<void> {
    if (!this.isConfigured()) return;
    await this.apiCall("sendMessage", {
      chat_id: this.chatId,
      text: `<b>${escapeHtml(title)}</b>\n${escapeHtml(detail)}`,
      parse_mode: "HTML",
    });
  }

  startPolling(): void {
    if (!this.isConfigured() || this.running) return;
    this.running = true;
    this.store.emitActivity({
      type: "telegram",
      message: "Telegram HITL long-polling started",
    });
    void this.pollLoop();
  }

  stop(): void {
    this.running = false;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      try {
        const updates = await this.apiCall<
          Array<{
            update_id: number;
            callback_query?: {
              id: string;
              data?: string;
            };
          }>
        >("getUpdates", {
          offset: this.offset,
          timeout: 25,
          allowed_updates: ["callback_query"],
        });

        for (const upd of updates ?? []) {
          this.offset = Math.max(this.offset, upd.update_id + 1);
          if (upd.callback_query?.data) {
            await this.handleCallback(upd.callback_query.id, upd.callback_query.data);
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  }

  private async handleCallback(callbackId: string, data: string): Promise<void> {
    const [prefix, action, id] = data.split(":");
    if (prefix !== "act" || !action || !id) return;

    let replyText = "Done";
    try {
      if (action === "pool") {
        this.store.moveToPool(id, "telegram");
        replyText = "Moved to 03_pool — starting deep web research...";
        void this.researchWorker.researchById(id).catch(() => {});
      } else if (action === "watch") {
        this.store.markWatching(id, "telegram");
        replyText = "Marked as watching";
      } else if (action === "drop") {
        this.store.dropOpportunity(id, "dropped_via_telegram", "telegram");
        replyText = "Archived (suppressed 90d)";
      } else if (action === "mute") {
        this.store.muteCompany(id, "telegram");
        replyText = "Company muted in blocklist.yml";
      }
    } catch (err) {
      replyText = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }

    await this.apiCall("answerCallbackQuery", {
      callback_query_id: callbackId,
      text: replyText,
    });
  }
}
