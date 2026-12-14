import { checkPricing, currentModel } from '../video-provider.mjs';

try {
  await checkPricing();
  console.log(`fal.ai принял ключ и вернул тариф для ${currentModel}.`);
  console.log('Эта проверка не запускает генерацию и не проверяет баланс.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
