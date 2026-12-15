-- The catalogue's rules (slice 9): each game's rules as numbered steps, for the catalog's public MCP server
-- (`get_rules`). They describe the games as the database runs them (see the game RPCs), in plain words.
-- Read-only for the catalog service, like the rest of catalog.games.

alter table catalog.games add column rules text[] not null default '{}'
  constraint rules_are_short check (cardinality(rules) <= 12 and array_to_string(rules, '') !~ '[<>]');

update catalog.games set rules = array[
  'Everyone gets a secret word on their phone. Most share one word; the undercover players get a close but different word; Mr. White gets none. Nobody is told which side they are on.',
  'When the TV calls your name, say one word out loud that fits your word: too obvious and the others will work it out, too vague and you look suspicious.',
  'Talk it over: whose clue did not quite fit?',
  'Everyone votes on their phone. The player with the most votes is out, and their role is shown.',
  'If Mr. White is voted out, they get one guess at the civilians'' word. A right guess wins the game for Mr. White alone.',
  'The civilians win when every undercover player and Mr. White are out; the infiltrators win when only one civilian is left.'
] where slug = 'undercover';

update catalog.games set rules = array[
  'Before the game, each player picks a topic they know (and can describe it in a line); some questions will be about it, credited to them.',
  'The host picks a length: short (3 rounds), standard (5) or full (8). Brain teasers always open and connections always close; in between come rounds like fake or real, lightning, pictures, in order and closest wins.',
  'Everyone answers the same question on their phone at once. A right answer scores 500 to 1,000 points: the faster, the more. Estimates score by how close they come.',
  'In a connections question the clues appear one at a time, so answering early scores more.',
  'After each question the TV shows the answer, how the room answered and the leaderboard.',
  'Going into the final round, whoever is last gets a double-points joker. Most points at the end wins.'
] where slug = 'quiz-night';

update catalog.games set rules = array[
  'Players can pick up to three interests in the lobby, and the deck leans toward them.',
  'One player is the guesser and turns their back to the TV. The word shows big on the TV, never on the guesser''s phone.',
  'Everyone else shouts clues without saying or spelling the word.',
  'The guesser taps Got it or Pass on their phone, against the clock (45, 60 or 90 seconds, set by the host).',
  'Turns rotate until everyone has guessed (once or twice each). The most words got wins.'
] where slug = 'heads-up';
