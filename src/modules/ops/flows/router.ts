import { tagIntent } from "../../../core/inbound/state";
import { sendText } from "../../../core/wa/send";
import type { Incoming } from "../../../core/wa/types";
import type { Ctx } from "../ctx";
import { acceptShift, cancelShift, cmdShifts, coverShift, declineShift, discardDraft, draftShifts, flushOffers, isShiftText, publishDraft, SHIFT_EXAMPLES, takeShift } from "./shifts";
import { addContacts, cmdTeam, cmdTeamAdd, cmdTeamRemove, inviteText, isManager, markJoined, personOf, setStopped, type Person } from "./team";

const MANAGER_HELP = `*Shifts*
Type them, one per line:
${SHIFT_EXAMPLES}

*SHIFTS* — next 7 days (or *SHIFTS TODAY*, *SHIFTS TOMORROW*)
*SHIFT CANCEL 12* — cancel one
*SHIFT COVER 12* — offer one to the rest of the team

*Team*
*TEAM* — who's on it
*TEAM ADD +12015551234 Ravi* — or share a contact with me
*TEAM REMOVE Ravi*
*TEAM INVITE* — link for new people`;

const STAFF_HELP = `*SHIFTS* — your shifts
*CAN'T 12* — tell your manager you can't work shift 12
*STOP* — turn these messages off`;

const words = (text: string) => {
  const [first = "", ...rest] = text.trim().split(/\s+/);
  return { cmd: first.toUpperCase().replace(/[^A-Z]/g, ""), arg: rest.join(" ") };
};
const OWN_WORDS = new Set(["TEAM", "SHIFT", "SHIFTS"]);
const shiftNo = (s: string) => Number(s.trim().replace(/^#/, "") || NaN);

/** Messages that are ours even when another module claims the sender: our buttons, TEAM / SHIFT(S), and shift lines for people on the team. */
export async function takesMessage(ctx: Ctx, msg: Incoming): Promise<boolean> {
  const ours = msg.replyId?.startsWith("ops_") ?? false;
  if (msg.replyId && !ours) return false;
  if (!ours && !msg.text.trim()) return false;
  const person = await personOf(ctx, msg.phone);
  if (!person) return false;
  return ours || OWN_WORDS.has(words(msg.text).cmd) || (isManager(person) && (await isShiftText(ctx, msg.text)));
}

/** Everything from an owner, manager or staff member. */
export async function handleTeamMessage(ctx: Ctx, msg: Incoming): Promise<void> {
  const person = await personOf(ctx, msg.phone);
  if (!person) return;
  const { member } = person;
  const { cmd, arg } = words(msg.text);

  if (!msg.replyId && member && (cmd === "STOP" || cmd === "START") && !arg) {
    await tagIntent(ctx, msg.id, `ops_${cmd.toLowerCase()}`);
    await markJoined(ctx, member, msg.id);
    await setStopped(ctx, member, cmd === "STOP", msg.id);
    if (cmd === "STOP") return void (await sendText(ctx, msg.phone, "Shift messages are off. Please check your shifts with your manager. Reply START to turn them on."));
    await sendText(ctx, msg.phone, "Shift messages are on.");
    await flushOffers(ctx, { ...member, joinedAt: ctx.now(), stoppedAt: null });
    return;
  }

  let welcomed = false;
  if (member) {
    welcomed = await markJoined(ctx, member, msg.id);
    if (welcomed || cmd === "JOIN") {
      await sendText(ctx, msg.phone, `Hi ${member.name} 👋 You'll get your shifts at ${ctx.cfg.businessName} here.\n\n${isManager(person) ? MANAGER_HELP : STAFF_HELP}`);
      welcomed = true;
    }
    // Their window just opened: offers that were waiting go out now.
    await flushOffers(ctx, { ...member, joinedAt: member.joinedAt ?? ctx.now() });
  }

  // The welcome already says everything a greeting would.
  if (welcomed && !msg.replyId && ["JOIN", "HI", "HELLO", "HELP"].includes(cmd)) return void (await tagIntent(ctx, msg.id, "ops_join"));
  if (msg.replyId) return handleButton(ctx, person, msg);
  if (msg.type === "contacts" && isManager(person)) {
    await tagIntent(ctx, msg.id, "ops_contacts");
    return addContacts(ctx, person, msg);
  }
  if (await runCommand(ctx, person, cmd, arg, msg)) {
    await tagIntent(ctx, msg.id, `ops_${cmd.toLowerCase()}`);
    return;
  }
  if (isManager(person) && (await draftShifts(ctx, msg.phone, msg.text, msg.id))) {
    await tagIntent(ctx, msg.id, "ops_draft");
    return;
  }
  await tagIntent(ctx, msg.id, "ops_unread");
  if (welcomed) return;
  await sendText(ctx, msg.phone, `Sorry, I didn't get that.\n\n${isManager(person) ? MANAGER_HELP : STAFF_HELP}`);
}

async function handleButton(ctx: Ctx, person: Person, msg: Incoming): Promise<void> {
  const at = msg.replyId!.indexOf(":");
  const kind = msg.replyId!.slice(0, at);
  const id = msg.replyId!.slice(at + 1);
  await tagIntent(ctx, msg.id, kind.slice(0, 40));
  const { member } = person;
  if (member && kind === "ops_yes") return void (await acceptShift(ctx, member, Number(id), msg.id));
  if (member && kind === "ops_no") return void (await declineShift(ctx, member, Number(id), msg.id));
  if (member && kind === "ops_take") return void (await takeShift(ctx, member, Number(id), msg.id));
  // Roles are checked on the tap, not when the button was sent: people change jobs.
  if (isManager(person)) {
    if (kind === "ops_send") return void (await publishDraft(ctx, msg.phone, id, msg.id));
    if (kind === "ops_drop") return void (await discardDraft(ctx, msg.phone, id));
    if (kind === "ops_cover") return void (await coverShift(ctx, msg.phone, Number(id), msg.id));
  }
  await sendText(ctx, msg.phone, "That button doesn't work any more. Send *HELP* to see what I can do.");
}

/** Exact commands; false = not one. */
async function runCommand(ctx: Ctx, person: Person, cmd: string, arg: string, msg: Incoming): Promise<boolean> {
  const to = msg.phone;
  const manager = isManager(person);
  const sub = words(arg);
  switch (cmd) {
    case "HELP":
    case "HI":
    case "HELLO":
      if (arg) return false;
      await sendText(ctx, to, manager ? MANAGER_HELP : STAFF_HELP);
      return true;
    case "SHIFTS":
      if (arg && !/^(today|tomorrow)$/i.test(arg)) return false;
      await cmdShifts(ctx, to, person.member, manager, arg);
      return true;
    case "CANT":
    case "CANNOT":
      if (!person.member || !/^(?:work\s+)?#?\d+$/i.test(arg)) return false;
      await declineShift(ctx, person.member, shiftNo(arg.replace(/^work\s+/i, "")), msg.id);
      return true;
    case "SHIFT":
      if (!manager) return false;
      if (sub.cmd === "CANCEL") await cancelShift(ctx, to, shiftNo(sub.arg), msg.id);
      else if (sub.cmd === "COVER") await coverShift(ctx, to, shiftNo(sub.arg), msg.id);
      else return false;
      return true;
    case "TEAM":
      if (!manager) {
        await sendText(ctx, to, "Only managers can see or change the team.");
        return true;
      }
      if (!arg) await cmdTeam(ctx, to);
      else if (sub.cmd === "ADD") await cmdTeamAdd(ctx, person, to, sub.arg, msg.id);
      else if (sub.cmd === "REMOVE") await cmdTeamRemove(ctx, person, to, sub.arg, msg.id);
      else if (sub.cmd === "INVITE") await sendText(ctx, to, inviteText(ctx));
      else return false;
      return true;
    default:
      return false;
  }
}
