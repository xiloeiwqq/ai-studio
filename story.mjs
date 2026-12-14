export const interviewSeconds = 20;
export const goalsLimit = 800;

export function futurePrompts(goals) {
  const intention = `In their own words, the student said: «${goals}». Identify what they want to achieve and the concrete details that describe it. Use those details as the story brief. Greetings and introductions stay in the original interview.`;
  const setting = 'A realistic, optimistic glimpse of the student three years after their Singularity college interview. Use the portrait for the student’s appearance only. Design the entire environment around the student’s own account: the location, background, lighting, clothing, tools, objects and people nearby. Carry over concrete details from the account whenever they fit. Fill in missing details with a believable setting where the described achievement could happen. No captions, logos, voice-over or spoken dialogue. Include sounds that belong to the setting and the action.';
  return [
    `${setting} ${intention} First future shot: show the student achieving their goal through one visible action at the place where it would naturally happen. Put the result in view from the opening frame and stay with the action.`,
    `${setting} ${intention} Final future shot: show one plausible next accomplishment that follows from the same goal. Build the surroundings around what the student is doing now, keeping relevant places, people or objects consistent with the earlier achievement. End on the student's reaction.`,
  ];
}

export function eventFuturePrompts(goals) {
  const intention = `The prospective student described these goals for the next three years: «${goals}». Use them as the story brief.`;
  const setting = 'A realistic, optimistic glimpse of the student at Singularity college three years after the interview. Keep the same recognizable protagonist. The college and the people around them feel natural. No captions, logos, voice-over or spoken dialogue. Leave room for real location sound.';
  return [
    `${setting} ${intention} First future shot: show that the student has achieved the stated goals through a clear visible payoff. Choose one action that conveys the goals together when possible. For example, show them demonstrating their own working project if they wanted to build one. Open on the achievement and stay on the same action for the whole shot.`,
    `${setting} ${intention} Final future shot: at the college event in the reference, show one specific accomplishment that goes beyond the original goals and follows from them. For example, show peers trying the student's project or a team following their lead. Choose the payoff to fit the student's own ambitions and the event footage. Make the protagonist's role obvious through action. End on their reaction.`,
  ];
}
