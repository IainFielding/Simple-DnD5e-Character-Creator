# Changelog

All notable changes to the Simple D&D Character Creator.

## 3.7.1

### Changed

- **World of Warcraft spells with a prerequisite are offered only to characters who meet it.** The
  World of Warcraft module adds some spells to class lists that only certain characters may learn.
  Each one's description says who: Frost Nova, on the Wizard list, needs the Mage hero class, and
  Arcane Pulse, also on the Wizard list, needs the Nightborne lineage. Before, every Wizard was
  offered both. Spell lists now hide a spell whose hero class or lineage your character doesn't
  have. This applies when you create a character, when you level up, and to Magic Initiate. A new
  **Prereq** filter on the spell list is set to **Prereq: met** by default. Set it to **Prereq: any**
  to see them all. The filter appears only when the list has such a spell. Each of these spells
  shows what it needs, such as **Mage** or **Nightborne**. Quick Build never chooses a spell your
  character doesn't meet the prerequisite for. The prerequisites come from the World of Warcraft
  module's own spells; the printed book lists some of these spells, such as Frost Nova, without one.

## 3.7.0

### Added

- **Hover a skill, tool or saving throw to see what it does.** On the Choices page and the
  level-up trait screen, hovering a skill or saving throw shows its rules entry, and hovering a tool
  or weapon shows its item. The text is dnd5e's own, so it follows your world's rules version and
  language. Languages and armor types have no entry, so they show only their name, as before.
- **See which choices suit your character.** Skill, tool and saving throw options now show the
  ability they use, such as **INT** on Arcana. The ability is highlighted in gold when it is one of
  your character's two highest scores, and a line above the options says which those are.
- **Give a character you built to a player.** When a GM makes a new character, a **Give to** list
  of the world's players appears on the Review page, on the Quick Build screen and on the
  Ready-made screen. At Create, the player you choose becomes the character's owner, and it becomes
  their character if they don't have one yet. **Keep it myself** leaves it with you, as before. The
  list isn't shown when you build into a blank sheet you prepared for a player, because that sheet
  already belongs to them.
- **Skip levels with nothing to choose.** A new option in **Level-Up Options**, off by default.
  When it's on, Next and Back pass over any level whose only decision is hit points, and those
  levels keep the hit points they start with. A level-up that opens on such a level starts at the
  first level with something to choose, or at Review if there isn't one. Skipped levels stay in
  the list on the left, so a player can still open one to roll or change its hit points, and
  Review still lists everything they grant.
- **The Diagnostics report checks your classes, species and backgrounds.** A new **Content
  checks** section lists choices that a player can't finish as written, such as a feature that
  asks for two languages but lists only one, and grants or choice lists that point at an item that
  no longer exists. It covers everything the creator offers and the features those items grant.
  Imported and homebrew content is where these usually turn up, and the line names the item, its
  compendium and the level, so you know what to fix.

### Changed

- **A class's suggested subclass is picked for you.** When a class names a suggested subclass,
  as homebrew classes can, the subclass choice now starts on it, as dnd5e's own level-up does. It
  is marked with a star that reads, for example, "Suggested for Cleric", and you can still pick
  another. A class whose subclass is fixed still offers only that one. This applies on level-up
  and on the Choices page for a class that takes its subclass at 1st level.

- **Choice cards are easier to read.** On the Choices page and the level-up screen, proficiency
  choices always use the compact cards with a small icon, and cards are as wide as the spell cards,
  so long names such as "Great Weapon Fighting" are no longer cut short beside their badge.

### Fixed

- **A choice that asks for more than it lists gives you every pick.** Some imported classes ask for
  more picks than their list holds. A Rogue's Thieves' Cant, for example, asks for two languages but
  lists only Thieves' Cant. Before 3.6.2 the Choices page could never be finished, and in 3.6.2 it
  finished with Thieves' Cant alone, a language short. When such a choice allows replacements, it
  now also lists every other option of the same kind, as dnd5e's own level-up does. For Thieves'
  Cant that is every language, so you take Thieves' Cant and one more.
  ([#94](https://github.com/IainFielding/Simple-DnD5e-Character-Creator/issues/94))
- **Level-up no longer offers the other rules edition's options in a choice that lists them from
  the compendiums.** A 2024 Artificer's **Magic Item Plans** offered Tasha's 2014 **Infuse Item**,
  because both editions file their infusions the same way. Character creation already kept such
  choices to the edition of the class, species or background asking; level-up now does too. If
  that edition has nothing of the kind at all, for example a 2014 class in a 2024 world where dnd5e
  hides the 2014 compendiums, both now offer every edition instead of an empty choice that was
  silently skipped. A note above the choice says so and tells the GM where to turn that edition's
  options on, as the Species and Background pages already do. It appears on the Choices page, in
  the Species page's lineage panel and on the level-up screen.

## 3.6.2

### Fixed

- **A choice you already have no longer blocks the Choices page.** When a class, species or
  background asked you to choose proficiencies the character already had from somewhere else, such
  as a homebrew Artificer that both grants light armor, medium armor and shields and asks you to
  choose three of them, every option was greyed out as "Already gained elsewhere". The choice could
  never be finished, so Next stayed blocked. Now, as in dnd5e's own level-up, the choice asks only
  for what is left. If nothing is left, the choice is ticked off and marked **Already have**, with a
  note saying why. A character built with such a choice, by the creator or by dnd5e's own advancement
  flow, is also no longer offered **Repair this level** for it, which had nothing it could pick.

### Changed

- **Options you already have are marked.** On the Choices page, a proficiency or language the
  character already has from another source now carries a **Known** badge, as on the level-up
  page, instead of only being greyed out. Hovering it shows where it came from, such as "Already
  granted by Artificer".

## 3.6.1

### Added

- **House rule: offer 2014 subclasses to 2024 classes.** A new setting in **House Rules** lets a
  2024 class take a subclass written for the 2014 rules, such as Circle of Stars from Tasha's
  Cauldron of Everything for a 2024 Druid. The 2024 rules allow this, and the subclass is taken at
  the 2024 class's subclass level. It is off by default, so each class is offered only subclasses
  from its own edition, as before. A 2014 class is never offered 2024 subclasses, and a 2014
  subclass is not listed when the 2024 class already has one of the same name.
  ([#94](https://github.com/IainFielding/Simple-DnD5e-Character-Creator/issues/94))
- **Diagnostics report for bug reports.** A new **Diagnostics** button in the module settings
  (GM only) opens a report to copy or download: your Foundry, system and module versions, the
  rules version setting, which compendium packs dnd5e is hiding and why, what the creator can offer
  each class from what is left, and the console's recent errors and warnings. The bug report form
  now asks for it. The report leaves out your world's name and your users' names.

### Fixed

- **A 2014 class can be built in a 2024 world.** dnd5e 6.1 hides the 2014 species and backgrounds
  in a 2024 world unless the GM turns them on, but a 2014 class from a module, such as the
  Artificer from Tasha's Cauldron of Everything, is still listed. Choosing one left the Background
  and Species pages with nothing to pick, so the character could not be finished. When none of a
  class's own edition is available, those pages now list every edition, with a note saying why and
  how a GM can turn the class's edition on in dnd5e's **Compendium Browser Sources** settings.
  Feats and other options chosen for that species or background come from the species or
  background's own edition.
  ([#94](https://github.com/IainFielding/Simple-DnD5e-Character-Creator/issues/94))
- **Quick Build no longer picks a feature the character is too low a level for.** Building a
  2014 Artificer at level 3 or 5, it chose the Arcane Propulsion Armor infusion, which needs
  level 14, and dnd5e took it back with a warning.

## 3.6.0

### Changed

- **The creator is ready about eight times sooner after the world loads.** When a world loads,
  the creator reads classes, species, backgrounds, spells and equipment in the background, and a
  window opened before it finishes waits for it. In a world with nine content modules this took
  about 25 seconds and now takes about 3. The choices it offers are unchanged. What changed:
  - Spells above 1st level used to be opened one at a time, only to be set aside for being too
    high a level. Their levels are now read from a single list.
  - Items it only needs the name, picture or type of are read from the compendium's list instead
    of being opened, and a reference to an item that no longer exists is no longer looked up again
    for every list that mentions it.
  - Items opened together from the same compendium are fetched in one request, and each
    compendium's list is read once instead of up to seven times.
  - Only the book chapters that describe a class or subclass are opened, not whole books.
  - The ready-made characters are read after everything else, since the first screen only needs to
    know whether there are any. If you open **Ready-made** in the first few seconds after the world
    loads, it may take a moment to fill.
- **No more freeze after the world loads.** Reading the ready-made characters could lock up
  Foundry for two or three seconds just after the world loaded. They are now read a few at a time.

### Fixed

- **No more missing-image errors for classes from a world compendium or the dnd5e system's own
  compendiums.** The creator looked for their art in a folder that doesn't exist, which logged two
  errors per class in the browser console. Their cards now show the item's own icon.
- **No more missing-image errors in players' consoles.** A player who can't browse files had each
  possible picture for a class, species or background tried in turn, and every miss was logged as
  an error, a dozen for one card. The GM's client now lists the books' art when the world loads, and
  players pick from that list. Until the GM has loaded the world once after the creator or a book is
  installed, players see each item's own icon and a notice that the artwork will appear once the GM
  has loaded the world. It appears as soon as they do, without players reloading.
- **The blurred background behind small card icons shows again.** It asked for the icon at the
  wrong address, so it stayed blank and logged an error for every such card.
- **No more missing-image errors for books with no artwork.** For a species or class from a module
  that has no art folders, the creator tried a dozen possible file names anyway. It now shows the
  item's own icon straight away.
- **No more deprecation warnings from Update to New Content.** It read advancements and compared
  items in ways dnd5e 6.1 and Foundry 14 have renamed, logging hundreds of warnings per update.

## 3.5.0 — dnd5e 6.1

### Added

- **Update to New Content.** When a content module or dnd5e itself updates, the classes, species,
  backgrounds, spells and gear on existing characters stay on the old version until you delete them
  and add them again, which re-asks every choice. A character with outdated content now has
  **Update to New Content** in its sheet's ⋯ menu. It shows what will change and which of your
  choices carry over, then updates everything at once:
  - Changes are listed under each class, then species, background, feats, spells and equipment,
    each heading folded until you open it. Every item names the module it comes from and its old
    and new version. Items added before this release show "earlier version", because their old
    version was never recorded.
  - Toggles at the top choose which of those to update. Anything switched off stays as it is.
  - Items whose rules changed are updated in place. Uses spent, quantity, what's equipped and
    prepared, and a changed name or icon stay as they were.
  - When a class, species or background changed how it levels up (as many did in dnd5e 6.1 and the
    Player's Handbook 3.0), the character is rebuilt with the choices you already made: hit points,
    skills, ability increases, feats, subclass, fighting styles, invocations and so on. A choice
    that no longer fits is left for you to make, and the repair wrench opens straight after.
  - An item that looks edited can be kept as it is. Its description can be compared with the new
    one first.
  - A copy of the character is saved first. A player who can't create actors is offered a download
    instead, and must download it or tick **Proceed without backup**.
  The GM can stop players updating their own characters in **Level-Up Options**.
- **Humans start with Heroic Inspiration.** Under the 2024 rules a Human's Resourceful trait gives
  Heroic Inspiration after every Long Rest, but dnd5e never switches it on. A new Human now starts
  with it, and the creation chat card says so.
- **World of Warcraft hero classes and Renown.** With the D&D World of Warcraft module, a character
  can be built as a hero class: Death Knight, Demon Hunter, Evoker, Hunter, Mage, Priest, Shaman or
  Warrior. The hero's own features replace the class's, and a Death Knight, Demon Hunter or Evoker
  takes its fixed subclass. The same choice is offered when a character takes a new class at
  level-up. By default it is a **Play As** menu beside the class at the top of the Class page, showing
  each hero's badge. The class stays chosen, so a Death Knight is still a Paladin in the class menu,
  but the page shows the hero's own description and art from the World of Warcraft book, and the
  book's name beside the title. The GM can show hero classes as their own cards in the class list
  instead (**Hero classes** in the module settings). With
  dnd5e's Renown rule turned on, the Renown choices the module adds to classes, species and lineages
  are asked too. A Druid, Monk, Paladin, Rogue or Warlock also gets the module's class badge, as
  dragging the class onto a sheet does.
- **World of Warcraft specializations.** The World of Warcraft book suggests a way to play each
  class: Holy, Protection or Retribution for a Paladin, Arcane, Fire or Frost for a Mage. The Class
  page now offers these as an optional **Specialization** menu beside the class. The page's title
  names your choice, such as **Holy Paladin** or **Unholy Death Knight**, and the book's advice for
  it opens the page. The subclass, spells and feats it suggests
  are marked **Recommended for Holy** (or whichever you chose) when you pick them, at creation and at
  every level-up, and Quick Build follows it: its subclass, its spells, its fighting style, and its
  feats in place of ability increases where the character qualifies. The same menu opens the first
  screen of every level-up, so a character can take up a specialization later, change it, or drop
  it, and a class taken by multiclassing can choose one too.
- **Names for World of Warcraft's peoples.** Rolling a name for a Dracthyr, Draenei, Earthen,
  Forsaken, Goblin, Haranir, Mechagnome, Pandaren, Tauren, Troll, Vulpera or Worgen now uses names
  in that people's own style instead of the generic list. A World of Warcraft Goblin gets its own
  names, and a D&D Goblin keeps the ones it had. Lineages whose people are named differently get
  their own styles too: a Blood Elf, Void Elf, Night Elf or Nightborne; a Zandalari or Amani Troll;
  a Highmountain Tauren or Taunka; and a Krokul. The quick-start screen picks a lineage along with
  the species and shows it on the species card, for example "Elf (Blood Elf)", and the character is
  built with that lineage.
- **A Beast Master Hunter chooses Roving or Pet Specialization.** At level 6 the World of Warcraft
  Hunter takes one or the other, and the level-up page now offers them as a choice of one instead of
  two boxes that could both be ticked.

### Changed

- **Needs dnd5e 6.1 and Foundry 14.367.** dnd5e 6.0 is no longer supported. Update dnd5e before
  updating the module.
- **Ready for dnd5e 6.1.** dnd5e 6.1 shows only the content for a world's own rules edition unless
  the GM turns the other edition on: a 2024 world hides the 2014 classes, species, backgrounds,
  spells and items, and a 2014 world hides the 2024 ones. The creator follows the same setting
  everywhere, so its spell, feat and equipment lists now match its class and species lists. To keep
  offering 2014 content in a 2024 world after updating dnd5e, turn those sources back on in dnd5e's
  **Compendium Browser Sources** settings.
- **A feat choice recommends the feat it names.** Some choices name a feat but let you take any
  feat of that kind instead. In dnd5e 6.1, the Human's Versatile names Skilled but allows any origin
  feat. The named feat now sits under **Recommended**, with every other feat you can take listed
  below it under **Other**. This applies at creation and at level-up.
- **Choose your lineage on the Species page.** In dnd5e 6.1 an Elf, Gnome or Tiefling is one
  species with a lineage to choose (Drow, High Elf or Wood Elf, for example), and a Dragonborn or
  Goliath chooses an ancestry. That choice now sits beside the species you picked, and you choose
  it before moving on, instead of finding it several pages later. Lineages from other modules show
  up too, as long as they name the species they belong to.
- **Every lineage has its own card on the Species page.** The species list shows each lineage as a
  card of its own, such as **Elf (Drow)**, **Elf (Blood Elf)**, **Dragonborn (Gold Dragon
  Ancestor)** or **Goliath (Cloud Giant)**, instead of one Elf card with the lineage chosen beside
  it. Picking a card chooses the species and the lineage together, and the lineage's own description
  follows the species'. A lineage with its own art, such as the Player's Handbook's Drow, shows it on
  the card. The finished character's species reads the same way on the sheet, with the card's name
  and art.
- **The Class page shows the class's artwork.** Where the class's book has a painting of it, as the
  Player's Handbook and Forge of the Artificer do, it sits beside the class's description.
- **Back goes back to the list on the Class, Species and Background pages.** With a choice made,
  Back reopens the list it was chosen from instead of leaving the page. With the list open, Back
  goes to the previous page as before.

### Fixed

- **Choosing a spell's casting ability when a feat lets you choose it.** Some feats let you pick a
  spell and the ability you cast it with, such as Cold Caster in Heroes of Faerûn 2.0. Taken at a
  level-up, the creator never asked for the ability and always used the first one listed. It now
  asks, the same way it does for a species' spells.
- **Expertise in a skill from an origin feat.** A Rogue who took Expertise in a skill that their
  origin feat gave them, such as a Human whose Versatile pick is Skilled, was left with plain
  proficiency. Expertise is now applied after every other choice, so the skill is always there first.
- **Taking the same feat from both your species and your background.** A Human whose Versatile pick
  is Skilled, with a background that also gives Skilled (Noble, Scribe or Charlatan, for example),
  ends up with two copies of the feat. The character had the right skills, but each copy recorded
  all six of them instead of its own three. Each copy now records only the skills chosen for it.
- **A spell your oath or domain gives you, chosen again earlier.** A Paladin who picked Shield of
  Faith at level 1 and took the Oath of Devotion at level 3 kept two copies of it, and the extra copy used
  up one of their prepared spells. The chosen copy is now removed when the oath or domain grants the
  spell. A spell from a feat, a species or a background is still kept separately, because you can
  cast it in its own way as well.
- **A feat chosen through a class feature, on a multiclass character.** A feat counts its own
  levels by character level, not class level. When one was picked through a class feature at
  level-up, such as a fighting style, the creator counted only the class's levels, so a multiclass
  character missed any choice the feat makes at a higher level. It now counts the character's
  levels, as it already did for a feat taken in place of an ability increase.
- **Check Character no longer reports a 2024 Ranger's second Hunter's Mark.** Favored Enemy both
  gives you the spell and lets you cast it, and dnd5e keeps a copy of the spell for each. You
  can't remove the second copy, and a character built without the creator has it too, so the check
  doesn't report it any more.

## 3.4.0 — Milestone Levels & Check Character

### New

- **Milestone levels.** In a world that levels without XP, a GM can grant a level from a
  character's right-click menu in the Actors tab, to a group's characters from the group's
  right-click menu, or to several characters at once with the new **Grant Levels** button at the
  top of the Actors tab. The character's Level Up button lights up, and their owners get a chat
  card with a button to take the level. Players can still level up whenever they like; a grant
  tells them it's time. Granting twice before they level gives them two levels.
- **Check Character.** A report in the character sheet's ⋯ menu lists anything that looks skipped
  or wrong: choices never made at a level, hit points never set, cantrips not chosen, more spells
  prepared than allowed, and the same spell twice from the same source. It also notes spells still
  to prepare and a level waiting to be taken. Where the module can fix something, the report has a
  button for it: **Repair** for a skipped level, **Level Up** for a waiting one. The report itself
  changes nothing.
- **A welcome card for GMs.** The first time the module runs in a world, the GMs get a whispered
  card showing where everything is, with buttons that open House Rules, Level-Up Options, the
  Starting-Gold Store and the Magic Item Shop. After an update that adds features, they get a short
  note of what's new instead. The **Welcome and what's new cards** setting turns them off.

### Fixed

- **Level-ups are saved in one batch,** the way dnd5e 6.0 saves its own. They were saved in four
  parts at once, and the parts could interfere with each other, which could leave a granted
  feature on the sheet twice. Characters on unlinked tokens are now saved correctly too.
- **Opening a second window.** Clicking Create Character while the creator was open, or Level Up
  for a character who was already levelling, opened a new window in place of the first and left
  the first running unseen, without asking whether to discard it. The open window is now brought
  forward instead. Different characters can still level up side by side.
- **Chat card buttons after a reload.** The **Add to party** button on the creation card and the
  **Level Up** button on the level-up-ready card did nothing on a card that was already in chat
  when the world loaded.
- **Changing class part-way through a level-up.** With multiclassing on, picking a different
  class after looking at the first one left the first class's screens from other modules running
  unseen until the world was reloaded. They are now closed when the class changes.

### Licence

- **The module is now MIT-licensed.** It was previously freeware with all rights reserved. You
  can now copy, modify, translate and redistribute it, and pull requests and translations are
  welcome under the same licence.

## 3.3.3

### Improved

- **Spell-level chips on the level-up's Spells step.** When a level-up gains more than one level,
  a row of chips shows how many of your new spells can be of each spell level, and how many you've
  used, such as **Lvl 3 1/2**. Click a chip to show only the spells that pick can take, its level
  and below, and click it again to show everything. It works alongside the search and the other
  filters. A level-up of one level shows a single chip.
- **The magic shop's slot chips filter the shelf.** Click a rarity slot to show the items it can
  take, that rarity and lower, and click it again to show everything. It works alongside the
  category and rarity filters.
- **One spell swap for each level gained.** Classes that replace one spell when they gain a level
  now replace one for each level a level-up gains, rather than one per level-up. A Sorcerer going
  from 9th to 12th level can replace three. Each replacement follows the same spell-level limit as
  a new spell.

### Fixed

- **Spells learned across several levels are limited to the level they're learned at.** A level-up
  of several levels, including a Custom build above 1st level, asked for every new spell on one
  screen and allowed any spell up to the final level's highest slot. A 2014 Sorcerer built at 9th
  level could learn eight 5th-level spells, and a Wizard could write sixteen into its book. Each
  new spell is now limited to what the class could cast at the level it comes from, so that
  Sorcerer learns one 5th-level spell at most. This covers the Wizard's spellbook and the classes
  that change their spells only when they level up: the Bard, Sorcerer and Warlock, the 2014
  Ranger, the Eldritch Knight and the Arcane Trickster. Classes that change their spells after a
  long rest, such as the Cleric, Druid and 2024 Paladin, are limited only by their final level, as
  before, since they could have changed their list between levels anyway. Quick Build already
  levelled one level at a time and is unchanged.

## 3.3.0 — Wizard Spellbook Support & Spell Swapping

### New

- **Build into a blank character.** Tables that don't let players create actors can still use the
  creator. The GM makes an empty character and gives the player ownership of it, and the sheet
  gets a **Build Character** button (the gold hammer, also in the sheet's ⋯ menu and the Actors
  sidebar's right-click menu). The creator builds straight into that sheet, so the character keeps its
  folder and permissions. Anything else the GM left on the sheet, such as starting gold, stays. A
  ready-made character fills the sheet the same way. The button only appears on a character with no
  class, species or background.
- **Add to the party.** If your world has a primary party and you own it, the review screen has an
  **Add to [party]** tick box beside the PDF export, and the character joins as soon as it's created.
  The creation chat card also has an **Add to [party]** button for anyone who owns the party, so a
  GM can add a character a player built. Both are hidden from anyone who can't change the party.
- **Suggest for [class].** Once you've picked a class, one click arranges your ability scores in the
  order that class relies on, the same order Quick Build uses. It works with point buy, the standard
  array and a set you've already rolled.
- **Class guide.** Every class in the list shows a one-line summary of what it does and a rating of
  how much there is to keep track of, from one dot to three. The ratings are the 2024 Player's
  Handbook's own. The Artificer, which the book doesn't rate, is rated high.
- **The Level Up button lights up when it's time.** Once a character has the XP for their next
  level, the Level Up button on their sheet gets a glowing golden outline. The button still shows
  whenever the character can level. In a milestone world it never lights, because there's no XP
  to reach.
- **Maximum only hit points.** A fourth choice for the level-up hit points setting: every level
  gained takes the full hit die, applied automatically, including the levels Quick Build climbs
  for you. The default is still Player's choice.
- **Support for the Wizard's spellbook,** A Wizard's spellbook is now built to make use of the
  way the D&D system itself holds one: all of the Wizard's spells go on the sheet, and only
  its prepared allowance of them is prepared, with the rest in the book unprepared. That is six
  spells at 1st level and two more at every level after, so a 5th-level Wizard has 14 spells 
  rather than 9. The creation and levelling screens now include pages for managing the
  book: **Spellbook** for writing in new spells, and **Prepare** for choosing which of the Wizard's
  spells are prepared. On a level-up, Prepare lists every spell in the book, old and new, and nothing
  is ever removed. New spells fill the prepared slots first, so skipping Prepare still gives a legal
  character, and Quick Build fills the book too. Spells copied into the book during play don't
  reduce the two a level. A Wizard built before this version is offered the spells it's missing on
  its next level-up, and one with more prepared than its limit is told how many to unprepare.

### Improved

- **Chat card buttons wait for dnd5e.** The Add to party and Level Up buttons on this module's chat
  cards are now attached after the D&D system has finished preparing each card, using the system's
  own `dnd5e.renderChatMessage` hook.
- **Complexity dots sit under the class icon** in the class list, leaving the summary line the whole
  width of the row.
- **Clerics and Druids can change any number of prepared spells when they level up.** The rules
  let these classes change their prepared spells freely after a long rest, and the level-up now
  allows it: mark as many prepared spells as you like and choose a replacement for each. The 2014
  Paladin and Artificer work the same way. Every other class still replaces one spell.
- **Already-known spells are marked in the level-up's spell list.** A Wizard's book-only spells
  show faded, so the list doesn't read as if everything is prepared.
- **Spells you already have show up where you choose spells.** Always-prepared spells, feat and
  species spells, and spells from another class now appear on the Spells step's tabs as locked
  cards, marked **Always** or **Granted**, with a tooltip naming what gave them. On the Prepare tab
  they sit among the book, so you can see everything you'll have ready. They never count against
  your picks or your prepared limit.
- **Compare moved to the footer.** The Compare button now sits in the bottom bar beside Next, on
  every step that has one (spells, class, species, background), so it can't be squeezed off the end
  of the filter row on a smaller screen. The spell lists also lose their "Choose N more" label: the
  tab counts and the footer's hint already say it. The spell tabs wrap onto a second line when the
  window is narrow.
- **Cantrips come first.** When a level-up offers new cantrips, the Cantrips tab is first and the
  step opens on it, as it does at creation.
- **Right-click entries use Foundry v14's menu format.** The Level Up, Repair and Build Character
  entries no longer trigger v14's deprecation warnings, and keep working when v16 drops the old format.

### Fixed

- **2014 Clerics, Druids and Wizards prepare the right number of spells at 1st level.** Under the
  2014 rules these classes prepare their spellcasting ability modifier + 1 spells at 1st level
  (minimum one), but the creator gave every one a fixed count: 3 for a Cleric or Druid, and all 6
  of a Wizard's spells prepared. A Cleric with Wisdom 16 now prepares 4, and a Wizard with
  Intelligence 16 prepares 4 of its 6. The count follows your final scores, origin increases
  included, and changes if you go back and change them. Quick Build uses the same count.
- **2014 Bards, Sorcerers, Warlocks and Rangers learn new spells when they level up.** These
  classes know a set number of spells rather than preparing them, and the level-up read only the
  prepared count, which is zero for them. So they gained no new spells on any level-up, including
  the levels Quick Build climbs. The level-up now reads the class's Spells Known table.
- **Arcane Tricksters choose their cantrips.** The Player's Handbook's Arcane Trickster has no
  cantrip table of its own, so the creator offered none. It now offers two at Rogue 3 and a third at
  Rogue 10, alongside the Mage Hand the subclass grants.
- **A multiclass caster only learns spells of a level its own class could cast.** Spell slots are
  shared across every class, but each class learns spells as if it were the only one. A Cleric 5
  taking a first level of Wizard was offered 3rd-level Wizard spells; it's now offered 1st-level
  ones, as the rules intend. The same applies to Warlock pact slots beside another caster.
- **Ready-made characters follow your compendium sources.** The ready-made list ignored the
  system's Compendium Browser source settings, so it could show characters from packs the GM had
  turned off. It now uses the same sources as every other list in the creator.
- **The Background step shows its Read the Rules link,** like the Class and Species steps.
- **Players see the book artwork too.** The class, species and background art on the Quick screen
  and the entry chooser found its images by listing the art folders, which Foundry only allows for
  users with the "Use File Browser" permission. Most players don't have it, so they saw plain icons
  where the GM saw the Player's Handbook's paintings. Players now get the same artwork. The same
  change covers hosts such as The Forge, where the folder listing can come back empty for a GM too
  and module files may be served from another domain: the art is now found either way.
- **The Quick screen keeps the name you type.** A name typed into the Quick screen's name box never
  reached the character. The box only noticed its contents when clicked, and Create then rolled a
  new name anyway. The character is now created with the name in the box.
- **A failed build into an existing character is undone.** If a build stopped part-way, anything it
  had added to the sheet is removed, so trying again doesn't give the character two classes.

### Compatibility

- **Now requires the D&D 5e system 6.0.0 or later.** Earlier versions allowed 5.3.3, but it hasn't
  been tested since the move to 6.0. Worlds still on 5.3.x should stay on 3.2.0 of this module.
- Verified against **dnd5e 6.0.5** on Foundry **14.368**: 135 of 135 subclasses built identically to
  the system's own advancement, levels 1 to 20.

## 3.2.0 — Quick Build & Ready-Made Characters

### New

- **Three ways in.** The creator now opens by asking how you want to build: **step by step** (the
  full wizard, unchanged), **Quick Build**, or a **ready-made character**. All three finish on the
  same review screen, and nothing any of them chooses is locked — every pick is still yours to edit.
  Your GM can mark one of the three as **Recommended** in the settings, for a player who has not
  built a character before. The chooser stands aside for Ember, and for a half-built draft you are
  coming back to.
- **Quick Build.** Choose a class, a species and a background — or press the die beside any of them,
  or **Roll everything** — and the rest of the character is filled in: ability scores (the standard
  array, spent down that class's priority), a name rolled in your species' style, skills, starting
  spells and a default equipment pack. You see all of it before you commit. **Build step by step
  instead** carries whatever you have chosen into the full wizard rather than starting over.
- **Quick Build can start you at 3rd or 5th level.** Pick the level on the same screen and the
  character arrives ready to play at it — subclass chosen, ability increase spent, new spells
  learned, features taken. It is still the same three choices: the levels are filled in for you
  rather than handed back as a wizard to work through. Everything it picked is ordinary and
  editable afterwards, and if some part of a level needs your eye, the wrench on the sheet
  (*Repair this level*) offers exactly that level.
- **Ready-made characters.** The D&D system ships twelve finished 1st-level characters, one per
  class, and some content modules ship more. Ready-made gathers up whichever your world has, grouped
  by the book they came from, and hands you one as a character of your own — already built and
  already correct. Selecting one does not take it; a second, deliberate press creates it.
- **Artwork on the origin screens.** Classes, species and backgrounds now show the illustrations
  from the content modules you already own, where a book provides one.
- **The Magic Item Shop now sells, as well as gives.** Alongside the free picks there is a shelf to
  buy from, with a cart, a running total and what you have left to spend. Your coins are tidied into
  the largest sensible denominations at the end of the build.
- **Magic items on the review screen.** The free picks, anything bought and the bonus gold are
  listed before you commit, on both the creation review and the review at the end of a climb.

### Improved

- **The magic-item wealth table is now one row per level, 1 to 20**, instead of the Dungeon Master's
  Guide's four bands. Any table you had already set up is carried across automatically. Because the
  table now has a 1st-level row, a GM who fills it in can give starting characters magic items and
  gold — which the four-band table could never express, since the book's bands begin at 2nd level.
- **A 1st-level character can reach the Magic Items step.** Previously it appeared only on the climb
  to a higher starting level, so a 1st-level build could never see it whatever the GM configured.
- The magic shop can be filtered by rules edition.
- Verified against D&D 5e **6.0.3** on Foundry **14.368**.

### Fixed

- **Deft Explorer now brings Canny with it.** On a 2014-rules Ranger using Tasha's alternatives,
  choosing Deft Explorer in place of Natural Explorer granted Deft Explorer alone — Canny, which the
  rules give you at the same time, was silently left off the character. Swapping back now removes it
  again. Characters built before this fix are not repaired automatically; the wrench (*Repair this
  level*) will pick it up.
- **Origin artwork no longer goes stale.** Enabling or disabling a content module mid-session left
  the class, species and background screens showing the art they had found before the change.
- **Spells you are already given are no longer offered to you again.** In a world running both the
  Player's Handbook module and the system's own compendiums — the common arrangement — every spell
  exists twice, and the creator only recognised one of them. So a spell your class or background
  already grants could still appear in the list for you to choose, wasting the pick: the granted
  copy is always prepared and free to cast, while the chosen one takes up a prepared slot and burns
  a real one. Both the Spells step and Quick Build now match spells by what they *are* rather than
  which book they came from.

### Compatibility

- Requires the D&D 5e system **5.3.3 or later**; verified on **6.0.3**.
- Foundry **v14** only. This release deliberately does **not** install on Foundry v15, which has not
  yet been tested against.

---

## 3.1.0 — Magic Shop Rework

### New

- Repair skipped choices. D&D 5e lets a level finish with a choice left unmade: a fighting style never picked, an ability score improvement never spent, a subclass never chosen. When that happens, a wrench appears beside the Level Up button, in the sheet's header menu and on the character's right-click menu in the Actors sidebar. It reopens the level-up wizard on just that level's missing choices. Everything you already chose stays as it was, and a subclass picked late brings every feature it would have given you since. It also works on a level-20 character.
- Tasha's optional class features at creation. A 2014-rules class now lists its level-1 Tasha's options in the Choices step. You can give one up, or swap one for its Tasha's version, such as Favored Foe in place of Favored Enemy. Before, you could only change these later, at level-up.
- Already-known spells on the level-up spell page. The sidebar lists every spell the character already has, grouped by level. You can weigh a new spell against them for synergies and overlaps.
- Support for advancement types from other modules. If a module adds its own advancement type, such as Potent Dragonmark, the level-up wizard now shows that module's own screen inside the wizard. Before, those steps were skipped.

### Improved

- Magic Item Shop reworked and documented. It now appears at the end of the climb to a starting level above 1st, just before the review, rather than in character creation.
- Bonus gold: the player rolls it with a Roll button (Dice So Nice supported), and it goes into the character's purse. The level-up can't be applied until the gold is rolled.
- Item cards note when the character isn't proficient with an item, isn't strong enough to wear it, or can't attune to it (for example, "Attunement by a Bard").
- Creation chat card: shows the roll and the items picked.
- Search: now works in the level-up window.
- Spell choices limited to one school (Arcana Unleashed Savants, Arcane Undertaker, the "Mastered" feats) now offer only spells of that school, at both creation and level-up.
- The Class & Abilities step always shows the class switcher and the Read the Rules link, with a "Choose a Class" placeholder before you pick one.
- Verified on dnd5e 6.0.3.

### Fixed

- Duplicate features on 2014 characters. With multiclassing enabled, 2014 characters got two copies of their level-1 features, such as Second Wind, Fighting Style and the background feature.
- Blocked multiclassing. When a character doesn't meet the multiclass prerequisites, a class dragged onto the sheet is now refused outright. Before, the character still got the class through dnd5e's own wizard.
- Magic Initiate–style feats. Spells chosen for these feats at creation can now be swapped at later level-ups, for example the Arcane Warrior cantrip. Characters built before this fix aren't repaired.
- "Available spell" choices no longer offer spells above the character's level when you level up several levels at once.
- Spell choices with no set spell list, such as 2014 Magical Secrets and Signature Spells, now offer spells instead of an empty list.
- Arcana Unleashed Savant features now run their spell choices at level-up instead of being skipped.
- Level-up window closing. Opening the Magic Items step, or a screen from another module, no longer closes the window with a "template could not be found" error.

---

## 3.0.1

- Arcana Unleashed Wizard Savants now work as intended.
- Feats that can't be taken more than once should no longer be offered to players a second time.

---

## 3.0.0 — D&D 6.0 Support

- Official D&D game system version 6 support.
- Support for the Arcana Unleashed series.
- Support for Tasha's Cauldron of Everything v4.
- Enhanced testing.
- Characters starting at a higher level now get a magic item shop.

---

## 2.7.5

- Resolved UI issues with the Feat Picker.
- Added a rules-version lookup.

---

## 2.7.4 — D&D Game System 6.x Support

- Added support for the D&D game system 6.0.
- Spells you know are shown better.
- The spell filter works again.
- The gold store now has musical instruments and artisan tooling.

---

## 2.7.3

- Bug fixes, and support for PDF export.

---

## 2.7.2 — Subclass Spell List Support

- The spell page can add subclass spell lists.
- Extra filters on the spells.
- Added a compare option.

---

Earlier releases are listed at
<https://github.com/IainFielding/Simple-DnD5e-Character-Creator/releases>.
