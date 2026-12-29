// Group presentation only; hourly life events keep their own IDs and scenarios.
export function groupSleepPlans(plans) {
  const result = [];
  for (const plan of plans) {
    const previous = result.at(-1);
    if (previous && plan.title === 'Сон' && previous.title === 'Сон' &&
        previous.category === plan.category && previous.endsAt === plan.startsAt) {
      previous.endsAt = plan.endsAt;
      if (plan.status === 'active' || previous.status === 'active') previous.status = 'active';
      else if (plan.status === 'scheduled' || previous.status === 'scheduled') previous.status = 'scheduled';
      else if (plan.status === 'completed' || previous.status === 'completed') previous.status = 'completed';
    } else result.push({ ...plan });
  }
  return result;
}
