import { t, log } from "../config.mjs";

/**
 * Giving a character the GM built to one of the players.
 *
 * Offered on the creation Review page to a GM building a brand-new character, as a "Give to" list
 * of the world's players. At Create the chosen player becomes the character's owner and, when they
 * have no character assigned yet, it becomes theirs. A character built into an existing sheet (a
 * blank sheet the GM prepared for a player) already has its owner, so it is not offered there.
 */

/**
 * The players a character can be given to: every user who is not a GM, by name.
 * @returns {User[]}
 */
function players() {
  return (game.users?.filter(u => !u.isGM) ?? []).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The Review page's "Give to" list, or null when it is not offered: the user is not a GM, the
 * build goes into an existing sheet, or the world has no players.
 * @param {{actor: Actor5e|null, giveTo: string}} state
 * @returns {{label: string, note: string, options: {value: string, label: string, selected: boolean}[]}|null}
 */
export function giveToContext(state) {
  if ( !game.user?.isGM || state.actor ) return null;
  const list = players();
  if ( !list.length ) return null;
  const current = list.some(u => u.id === state.giveTo) ? state.giveTo : "";
  return {
    label: t("giveTo.label"),
    note: t("giveTo.note"),
    options: [
      { value: "", label: t("giveTo.keep"), selected: !current },
      ...list.map(u => ({ value: u.id, label: u.name, selected: u.id === current }))
    ]
  };
}

/**
 * Make a player the owner of a finished character, and assign it to them when they have none.
 * Never throws: a character that was built must not look failed because the hand-over didn't land,
 * so a failure is a notification and a log line.
 * @param {Actor5e|null} actor
 * @param {string} userId
 * @returns {Promise<boolean>}  Whether the player now owns the character.
 */
export async function giveToPlayer(actor, userId) {
  if ( !game.user?.isGM || !actor || !userId ) return false;
  const user = game.users?.get(userId);
  if ( !user || user.isGM ) return false;
  try {
    await actor.update({ [`ownership.${user.id}`]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER });
    if ( !user.character ) await user.update({ character: actor.id });
    return true;
  } catch ( err ) {
    log("could not give the character to the player", err);
    ui.notifications?.error(t("giveTo.failed", { player: user.name }));
    return false;
  }
}
