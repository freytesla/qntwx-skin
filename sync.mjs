import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const urlCode = process.env.URL_CODE || 'Frey0519';
const output = process.env.SNAPSHOT_PATH || 'data.json';
const endpoint = 'https://env-00jy72gj52c1.api-hz.cloudbasefunction.cn/functions/invokeFunction';

function requestMatches(response, name, test) {
  const request = response.request();
  return response.ok() && response.url() === endpoint && request.method() === 'POST' &&
    request.headers()['x-to-function-name'] === name && test(request.postDataJSON());
}

function waitFor(page, name, test) {
  return page.waitForResponse(response => requestMatches(response, name, test), { timeout: 25000 })
    .then(response => response.json());
}

async function retryTimeout(label, run) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (error.name !== 'TimeoutError' || attempt === 3) throw error;
      console.log('%s timed out, retrying (%d/2)', label, attempt);
      await delay(2000 * attempt);
    }
  }
}

function checkedRows(result, label) {
  if ((result.errCode && result.errCode !== '0') || !Array.isArray(result.data)) {
    throw new Error(label + ' did not return a list');
  }
  return result.data;
}

async function sync(page) {
  let firstInput;
  const firstRequest = waitFor(page, 'question-service', body => {
    const input = body.params?.[0];
    if (body.method !== 'list' || input?.kind !== 'public' || input.pageNo !== 1) return false;
    firstInput = input;
    return true;
  });

  const [boxResult, user, pinsResult, first] = await Promise.all([
    waitFor(page, 'DCloud-clientDB', body => body.command?.$db?.[0]?.$param?.[0] === 'ask_box_info'),
    waitFor(page, 'box_web', body => body.type === 'get_user_info'),
    waitFor(page, 'question-service', body => body.method === 'getPins'),
    firstRequest,
    page.goto('https://qntwx.cn/' + encodeURIComponent(urlCode))
  ]);
  const box = checkedRows(boxResult, 'Box')[0];
  if (!box || user.user_id !== box.user_id ||
      ![box.custom_url_code, box.default_url_code].includes(urlCode)) {
    throw new Error('The response does not belong to the requested box');
  }

  // Use the read methods already loaded by the public page, with its normal client configuration.
  const service = await page.evaluateHandle(() => {
    const modules = window.webpackJsonp;
    if (!modules?.push) throw new Error('Original site client was not loaded');
    const id = 'qntwx-snapshot-reader';
    let reader, cloud;
    modules.push([[id], {
      [id]: (_module, _exports, require) => {
        const loaded = Object.values(require.c).map(module => module.exports);
        cloud = loaded.find(exports => typeof exports?.uniCloud?.database === 'function')?.uniCloud;
        reader = loaded.find(exports =>
          typeof exports?.getDetail === 'function' && typeof exports?.getPins === 'function' &&
          typeof exports?.getBoxUser === 'function' && typeof exports?.list === 'function'
        );
      }
    }, [[id]]]);
    if (!reader) throw new Error('Original site public question reader was not loaded');
    return { reader, cloud };
  });

  const pinned = checkedRows(pinsResult, 'Pinned questions');
  const questions = [...checkedRows(first, 'Page 1')];
  const total = first.total;
  if (!Number.isSafeInteger(total) || total < 0) throw new Error('Invalid question count');
  for (let number = 2, more = first.hasMore; more; number++) {
    if (number > 400) throw new Error('Too many question pages');
    const result = await service.evaluate(({ reader }, input) => reader.list(input), {
      ...firstInput, pageNo: number
    });
    const rows = checkedRows(result, 'Page ' + number);
    if (result.total !== total || rows.length === 0) {
      throw new Error('Question list changed during synchronization');
    }
    questions.push(...rows);
    more = result.hasMore;
  }

  if (questions.length !== total || new Set(questions.map(row => row._id)).size !== total) {
    throw new Error('Fetched questions do not match the reported total');
  }
  for (const row of [...pinned, ...questions]) {
    if (!row._id || row.user_id !== box.user_id || row.is_public_reply !== true) {
      throw new Error('Unexpected question in public list');
    }
  }

  const details = new Map();
  for (const row of [...pinned, ...questions]) {
    if (details.has(row._id) || row.chat_list_complete === true) continue;
    const result = await service.evaluate(({ reader }, input) => reader.getDetail(input), {
      questionId: row._id, ownerId: box.user_id, publicOnly: true
    });
    const detail = result.data;
    if (detail?._id !== row._id || detail.user_id !== box.user_id ||
        detail.is_public_reply !== true || !Array.isArray(detail.chat_list) ||
        detail.chat_list.length !== detail.chat_count) {
      throw new Error('A public question did not return a complete conversation');
    }
    details.set(row._id, detail);
  }
  console.log('Verified %d complete conversations', details.size);
  const projectQuestion = row => {
    const { _id, question, create_time, update_time, chat_list } = details.get(row._id) ?? row;
    return { _id, question, create_time, update_time, chat_list: chat_list.map(
      ({ content, create_time, file_id, role }) => ({ content, create_time, file_id, role })
    ) };
  };
  const boxFields = ['user_id', 'default_url_code', 'custom_url_code', 'box_description', 'bg_img', 'status', 'range'];
  const publicBox = Object.fromEntries(boxFields.filter(key => key in box).map(key => [key, box[key]]));
  const publicUser = { user_name: user.user_name, avatar: user.avatar };
  const publicQuestions = questions.map(projectQuestion);
  const publicPins = pinned.map(projectQuestion);

  let previous = {};
  try {
    previous = JSON.parse(await fs.readFile(output, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const files = {};
  const fileIds = new Set([...publicQuestions, ...publicPins].flatMap(row =>
    row.chat_list.map(message => message.file_id).filter(Boolean)
  ));
  for (const id of fileIds) {
    const pictures = await service.evaluate(async ({ cloud }, fileId) => {
      if (!cloud) throw new Error('Original site file reader was not loaded');
      const response = await cloud.database().collection('file')
        .where({ _id: fileId }).field('pic').get();
      return (response.result ?? response).data?.[0]?.pic;
    }, id);
    if (Array.isArray(pictures)) files[id] = { pic: pictures.map(({ url }) => ({ url })) };
    else if (previous.files?.[id]) files[id] = previous.files[id];
  }
  await service.dispose();
  const snapshot = { url_code: box.default_url_code, box: publicBox, user: publicUser, pinned: publicPins, questions: publicQuestions, files, total };
  const { updated_at, ...oldSnapshot } = previous;
  if (JSON.stringify(snapshot) !== JSON.stringify(oldSnapshot)) {
    await fs.writeFile(output + '.tmp', JSON.stringify({ ...snapshot, updated_at: Date.now() }, null, 2));
    await fs.rename(output + '.tmp', output);
  }
  console.log('Verified %d public questions and %d pinned questions', total, pinned.length);
}

await retryTimeout('Browser synchronization', async () => {
  const browser = await chromium.launch({
    channel: process.env.QNT_BROWSER_CHANNEL || undefined
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await sync(await context.newPage());
  } finally {
    await browser.close();
  }
});




