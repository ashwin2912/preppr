import type { Module } from "../../core/module";
import { isGroupChat } from "../../core/wa/groups";
import { teamConfig } from "./config";
import { handle, handleGroup, isOurGroup, observe, onGroupUpdate, takes } from "./chat";
import { teamCfg, teamCtx, teamDeps } from "./ctx";
import { backlog, teamLane } from "./lane";

/**
 * The team's chat with the business brain (docs/team-brain.md): every
 * teammate's message is kept there, and /remember, /decision, /summary, /ask
 * (or "@vybd …" in a group) get an answer. One-to-one first; WhatsApp groups
 * with TEAM_GROUPS=1 on a number that can have them.
 */
export const teamModule: Module = {
  name: "team",
  config: teamConfig,
  staffPhones: (cfg) => teamCfg(cfg).team.members,
  // A team group is posted to like staff, so BOT_MODE never holds back the brain's answers there.
  isStaff: (ctx, chat) => (isGroupChat(chat) ? isOurGroup(ctx, chat) : Promise.resolve(false)),
  rateLimitExempt: (ctx, chat) => isGroupChat(chat) && teamCfg(ctx.cfg).team.groups,
  takes: (ctx, msg) => takes(teamCtx(ctx), msg),
  handle: (ctx, msg, info) => handle(teamCtx(ctx), msg, info),
  observe: (ctx, msg, info) => observe(teamCtx(ctx), msg, info),
  handleGroup: (ctx, msg, info) => handleGroup(teamCtx(ctx), msg, info),
  onGroupUpdate: (deps, field, update) => onGroupUpdate(teamDeps(deps), field, update),
  lanes: (deps) => [teamLane(teamDeps(deps))],

  async watchdog(deps, { alert }) {
    const n = await backlog(teamDeps(deps));
    if (n) await alert("team_brain_backlog", deps.now().toISOString().slice(0, 13), "team messages waiting more than 15 minutes for the business brain", { waiting: n });
  },
};
