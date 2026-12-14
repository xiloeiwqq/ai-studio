export const interviewSeconds = 20;
export const goalsLimit = 800;

export function futurePrompts(goals) {
  const intention = `The prospective student described these goals for the next three years: «${goals}». Use them as the story brief.`;
  const setting = 'A realistic, optimistic glimpse of the student at Singularity college three years after the interview. Keep the same recognizable protagonist. The college and the people around them feel natural. No captions, logos, voice-over or spoken dialogue. Leave room for real location sound.';
  return [
    `${setting} ${intention} First future shot: show that the student has achieved the stated goals through a clear visible payoff. Choose one action that conveys the goals together when possible. For example, show them demonstrating their own working project if they wanted to build one. Open on the achievement and stay on the same action for the whole shot.`,
    `${setting} ${intention} Final future shot: at the college event in the reference, show one specific accomplishment that goes beyond the original goals and follows from them. For example, show peers trying the student's project or a team following their lead. Choose the payoff to fit the student's own ambitions and the event footage. Make the protagonist's role obvious through action. End on their reaction.`,
  ];
}
