'use strict';

const byId = id => document.getElementById(id);
const selection = name => document.querySelector('input[name="' + name + '"]:checked').value;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function setupOrderPlayback() {
  const map = byId('order-map');
  const paths = [...map.querySelectorAll('[data-hop]')];
  const lengths = paths.map(path => path.getTotalLength());
  const marker = byId('order-marker');
  const track = byId('active-track');
  const run = byId('run');
  const step = byId('step');
  const ledger = [...byId('order-sequence').children];
  const hold = 850;
  let stages, frame, elapsed, previousTime, animation, playing, stepping;

  // Positive hops go from caller to service. A negative hop retraces the reply.
  function orderStages(real, scenario) {
    const shortage = scenario === 'shortage';
    const invalid = real && scenario === 'long';
    const quantity = shortage ? 100 : 25;
    const stock = shortage ? 50 : 100;
    const inventory = real ? 'WireMock' : 'The inventory mock';
    const result = [
      { key:'send', hops:[1], title:'Request received', note:`The test posts an order for ${quantity} units to /api/orders.` },
      { key:'stock', hops:[2], title:'Inventory checked', note:`${inventory} returns ${stock} units. ${shortage ? 'The request exceeds the available stock.' : 'The API can attempt the insert.'}` }
    ];
    if (!shortage) {
      result.push({ key:'insert', hops:[-2, 3], title:invalid ? 'Insert rejected' : 'Insert accepted', failed:invalid,
        note:invalid ? 'PostgreSQL rejects the 51-character SKU. The column allows 50 characters.' :
          real ? 'PostgreSQL inserts one row into orders.' : 'The database mock accepts the write without checking the column width.' });
      if (!invalid) result.push({ key:'publish', hops:[-3, 4], title:real ? 'Event published' : 'Producer called',
        note:real ? 'The API publishes OrderCreated to orders-topic and waits for Kafka to acknowledge it.' : 'The producer mock records the call. No Kafka record is written.' });
    }
    const lastService = shortage ? 2 : invalid ? 3 : 4;
    result.push({ key:'reply', hops:[-lastService, -1], title:shortage ? 'HTTP 422' : invalid ? 'Request failed' : 'HTTP 200 OK',
      failed:shortage || invalid,
      note:shortage ? 'The API returns “Insufficient inventory”. It skips the database write and the publish.' :
        invalid ? 'The insert error ends the request before the API can publish OrderCreated.' :
        real ? 'The test checks the HTTP status, then looks for its event on Kafka.' : 'The mock-based test can pass after checking the recorded call.' });
    if (real && !shortage && !invalid) result.push({ key:'read', hops:[5, -5], title:'Event verified',
      note:'The test consumer reads the record carrying its trace ID, then checks the SKU and quantity.' });
    return result;
  }

  function place(hop, fraction) {
    const i = Math.abs(hop) - 1;
    const point = paths[i].getPointAtLength(lengths[i] * (hop > 0 ? fraction : 1 - fraction));
    marker.setAttribute('transform', `translate(${point.x} ${point.y})`);
    marker.setAttribute('visibility', 'visible');
    track.setAttribute('href', '#' + paths[i].id);
  }

  function controls() {
    const finished = frame === stages.length;
    run.textContent = playing && !stepping ? 'Pause' : finished ? 'Replay' : frame || elapsed ? 'Continue' : 'Run order';
    step.disabled = finished;
  }

  function render() {
    const stage = stages[frame - 1];
    const end = frame === stages.length;
    const scenario = byId('scenario').value;
    byId('order-status').textContent = stage?.title ?? 'Ready to run';
    byId('order-note').textContent = stage?.note ?? (scenario === 'shortage' ? 'The test will request 100 units. Inventory has 50.' :
      scenario === 'long' ? 'The order has a 51-character SKU. Compare the insert with real services and mocks.' :
        'The test will request 25 units. Inventory has 100.');
    marker.classList.toggle('rejected', !!stage?.failed);
    track.classList.toggle('rejected', !!stage?.failed);
    byId('marker-sign').setAttribute('d', stage?.failed ? 'M-3-3l6 6m0-6-6 6' : 'm-4 0 3 3 5-6');
    const completed = stages.slice(0, frame).map(item => item.key);
    ledger.forEach(row => {
      const key = row.dataset.key;
      const isCurrent = stage?.key === key;
      const skipped = !completed.includes(key) && (end || (stage?.key === 'reply' && key !== 'read'));
      row.classList.toggle('done', completed.includes(key));
      row.classList.toggle('skipped', skipped);
      if (isCurrent) row.setAttribute('aria-current', 'step');
      else row.removeAttribute('aria-current');
      row.querySelector('small').textContent = isCurrent ? stage.title : skipped ? 'Skipped' : '';
    });
    map.querySelectorAll('[data-stage]').forEach(machine => {
      const key = ledger[Number(machine.dataset.stage) - 1].dataset.key;
      machine.classList.toggle('pending', frame > 0 && !completed.includes(key));
    });
    controls();
  }

  function stop() {
    cancelAnimationFrame(animation);
    previousTime = undefined;
    playing = stepping = false;
  }

  function reset() {
    stop();
    const real = selection('deps') === 'real';
    stages = orderStages(real, byId('scenario').value);
    byId('inv-label').textContent = real ? 'WireMock' : 'Inventory mock';
    byId('db-label').textContent = real ? 'PostgreSQL' : 'Database mock';
    byId('mq-label').textContent = real ? 'Kafka' : 'Producer mock';
    map.classList.toggle('can-consume', stages.at(-1).key === 'read');
    frame = elapsed = 0;
    marker.classList.remove('travelling');
    marker.setAttribute('visibility', 'hidden');
    track.removeAttribute('href');
    render();
  }

  function tick(now) {
    if (previousTime !== undefined) elapsed += now - previousTime;
    previousTime = now;
    const { hops } = stages[frame];
    const distance = hops.reduce((sum, hop) => sum + lengths[Math.abs(hop) - 1], 0);
    const dwell = stepping || !frame ? 0 : hold;
    const duration = reducedMotion.matches ? 0 : distance * 2.4;
    if (elapsed >= dwell + duration) {
      place(hops.at(-1), 1);
      marker.classList.remove('travelling');
      frame++;
      elapsed = 0;
      if (stepping || frame === stages.length) stop();
      render();
    } else if (elapsed >= dwell) {
      const t = (elapsed - dwell) / duration;
      let remaining = distance * t * t * (3 - 2 * t);
      for (const hop of hops) {
        const length = lengths[Math.abs(hop) - 1];
        if (remaining <= length) { place(hop, remaining / length); break; }
        remaining -= length;
      }
      marker.classList.add('travelling');
    }
    if (playing) animation = requestAnimationFrame(tick);
  }

  function play(singleStep) {
    if (frame === stages.length) reset();
    if (singleStep && frame && !stepping) elapsed = Math.max(0, elapsed - hold);
    if (!singleStep && stepping && frame) elapsed += hold;
    cancelAnimationFrame(animation);
    previousTime = undefined;
    playing = true;
    stepping = singleStep;
    controls();
    if (singleStep && reducedMotion.matches) tick(performance.now());
    else animation = requestAnimationFrame(tick);
  }

  run.onclick = () => {
    if (playing && !stepping) { stop(); controls(); }
    else play(false);
  };
  step.onclick = () => play(true);
  document.querySelectorAll('[name="deps"], #scenario').forEach(input => input.onchange = reset);
  paths.forEach(path => path.id = 'order-hop-' + path.dataset.hop);
  ledger.forEach(row => row.append(document.createElement('small')));
  reset();
}
setupOrderPlayback();

function setupParallelFlow() {
  const map = byId('parallel-map');
  const run = byId('race');
  const step = byId('trace-step');
  const packets = [byId('packet-a'), byId('packet-b')];
  const routes = new Map([...map.querySelectorAll('.edges path')].map(path =>
    [path.id, { path, length: path.getTotalLength() }]));
  const beat = 1700;
  let position = 0;
  let playing = false;
  let stepping = false;
  let animation, previousTime, stopAt;

  function move(packet, route, progress) {
    const { path, length } = routes.get(route);
    const t = Math.max(0, Math.min(1, progress));
    const point = path.getPointAtLength(length * t * t * (3 - 2 * t));
    packet.setAttribute('transform', `translate(${point.x} ${point.y})`);
    packet.setAttribute('visibility', 'visible');
  }

  function render() {
    const traced = selection('match') === 'trace';
    const end = traced ? 5 : 4;
    const stage = Math.floor(position);
    const progress = position - stage;
    const reading = stage === 3;
    const readBoth = stage >= 4;
    const rows = stage >= 2 ? 2 : stage === 1 ? Number(progress >= .34) + Number(progress >= .50) : 0;
    const events = stage >= 3 ? 2 : stage === 2 ? Number(progress >= .60) + Number(progress >= .86) : 0;

    byId('row-count').textContent = rows + (rows === 1 ? ' row' : ' rows');
    byId('event-first').textContent = events ? 'sku-1 × 25  ·  bb23' : 'Waiting for records…';
    byId('event-second').textContent = events === 2 ? 'sku-1 × 25  ·  aa10' : '';
    byId('reader-a').textContent = !readBoth ? 'Waiting' : !traced ? 'Took bb23' : stage === 5 ? 'Matched aa10' : 'Skipped bb23';
    byId('reader-b').textContent = !readBoth ? 'Waiting' : traced ? 'Matched bb23' : 'Took bb23';

    for (const packet of [...packets, byId('copy-b')]) packet.setAttribute('visibility', 'hidden');
    if (progress > 0 && !reducedMotion.matches) {
      if (stage < 3) {
        packets.forEach((packet, i) => {
          const fraction = stage === 1 ? (progress - (i ? 0 : .16)) / .68 :
            (progress - (i ? 0 : .26)) / .60;
          if (fraction <= 0 || fraction >= 1) return;
          if (stage === 1) move(packet, 'write-orders', 1 - Math.abs(2 * fraction - 1));
          else move(packet, (stage ? 'publish-' : 'send-') + (i ? 'b' : 'a'), fraction);
        });
      } else if (reading) {
        move(packets[1], 'read-b', progress);
        move(byId('copy-b'), 'read-a', progress);
      } else if (stage === 4 && traced) {
        move(packets[0], 'read-a', progress);
      }
    }

    const notes = [
      'Both tests send the same SKU and quantity to the API.',
      'Both inventory checks succeed. The API inserts one row for each order.',
      'The API publishes two OrderCreated records. B’s record lands in the topic first.',
      'Both consumers read the first record. Its trace ID is bb23.',
      traced ? 'B keeps its own event. A skips bb23 and reads the next record.' :
        'Both body assertions pass. Test A used B’s event and never checked its own.',
      'A keeps aa10. Each test can now check the SKU and quantity on its own record.'
    ];
    const titles = ['Two orders', 'Database writes', 'Kafka publish', 'First read',
      traced ? 'One match' : 'False positive', 'Both traces matched'];
    const note = byId('trace-note');
    if (note.textContent !== notes[stage]) {
      byId('trace-status').textContent = titles[stage];
      note.textContent = notes[stage];
    }
    run.textContent = playing && !stepping ? 'Pause' : position === end ? 'Replay' :
      position ? 'Continue' : 'Run both tests';
    step.disabled = position === end;
  }

  function stop() {
    cancelAnimationFrame(animation);
    previousTime = undefined;
    playing = stepping = false;
  }

  function tick(time) {
    if (previousTime !== undefined) position = Math.min(stopAt, position + (time - previousTime) / beat);
    previousTime = time;
    if (position === stopAt) stop();
    render();
    if (playing) animation = requestAnimationFrame(tick);
  }

  function play(singleStep) {
    stop();
    const end = selection('match') === 'trace' ? 5 : 4;
    if (position === end) position = 0;
    stopAt = singleStep ? Math.floor(position) + 1 : end;
    if (singleStep && reducedMotion.matches) position = stopAt;
    else {
      playing = true;
      stepping = singleStep;
      animation = requestAnimationFrame(tick);
    }
    render();
  }

  run.onclick = () => {
    if (playing && !stepping) { stop(); render(); }
    else play(false);
  };
  step.onclick = () => play(true);
  document.querySelectorAll('[name="match"]').forEach(input => {
    input.onchange = () => {
      stop();
      // Keep the produced records and compare how the consumers read the same topic.
      position = Math.min(position, 3);
      render();
    };
  });
  render();
}
setupParallelFlow();

function showHost() {
  const test = selection('host') === 'test';
  byId('invocation').textContent = test ? 'dotnet test Tests/Tests.csproj' : 'dotnet run --project AppHost';
  byId('apphost').classList.toggle('test-mode', test);
  const host = test ? selection('apihost') : 'aspire';
  const [source, url, note] = {
    aspire: ['Api.csproj', 'http://localhost:…', 'The API runs as its own process, as aspire run starts it.'],
    inprocess: ['test process', 'in-memory', 'The API runs inside the test process, so its breakpoints hit while you debug a test.'],
    container: ['api:latest image', 'http://localhost:…', 'The API runs from its published image, the artifact you ship.']
  }[host];
  const cell = byId('api-source');
  if (cell.textContent !== source && !reducedMotion.matches) cell.animate([{ opacity: 0, transform: 'translateY(-6px)' }, {}], 350);
  cell.textContent = source;
  byId('api-url').textContent = url;
  byId('api-row').classList.toggle('redirect', host !== 'aspire');
  byId('host-note').textContent = test ? `ApiFixture points the inventory URL at WireMock and sends traces to the test dashboard. ${note}` :
    'The API calls the example inventory service at its configured URL. Aspire sends traces to the AppHost dashboard.';
}
document.querySelectorAll('[name="host"], [name="apihost"]').forEach(input => input.onchange = showHost);
showHost();

function setupTraceView() {
  const view = byId('waterfall');
  const run = byId('trace-run');
  const step = byId('trace-run-step');
  const lines = [...byId('trace-code').querySelectorAll('[data-line]')];
  const test = 'Should_PublishKafkaMessage_When_OrderIsCreated';
  const joins = 'ASP.NET Core reads traceparent, so the API’s spans land in this test’s trace. The API has no test code.';
  const calls = 'The call is a span with its request and response bodies. It sends the test’s traceparent header.';
  const starts = 'TUnit opens one trace for the test and names it after the test method.';
  // Times are % of the passing run. Span: [start, length, depth, name, service, status]. Event: [at, title, note].
  const runs = {
    pass: {
      end: 100,
      intro: 'The test stubs 100 units for its own SKU, orders 25 and reads the event back.',
      spans: [[0, 100, 0, test, 'functional-tests'], [4, 58, 1, 'POST /api/orders', 'functional-tests', '200'],
        [6, 54, 2, 'POST /api/orders', 'api', '200'], [8, 9, 3, 'GET /inventory/{sku}', 'api → WireMock', '200'],
        [19, 7, 3, 'INSERT INTO orders', 'api → PostgreSQL'], [28, 30, 3, 'publish orders-topic', 'api → Kafka']],
      lines: { setup: [0, 4], post: [4, 62], status: [62, 64], consume: [64, 96], assert: [96, 100] },
      events: [[0, 'Test starts', starts], [4, 'The test calls the API', calls], [6, 'The API joins the trace', joins],
        [8, 'Inventory from WireMock', 'WireMock returns the stub this test set up, matched on its trace ID.'],
        [19, 'Row in PostgreSQL', 'One row in the real ordersdb, with the schema from orders.sql.'],
        [28, 'Event to Kafka', 'OrderCreated goes to orders-topic with traceparent in its headers.'],
        [64, 'The test reads its event', 'The consumer skips records from other traces, then the test checks SKU and quantity.'],
        [100, 'Test passed', 'One trace, from the test’s request to its Kafka record. Open it at localhost:18888.']]
    },
    fail: {
      end: 40, missing: 'setup', failsAt: 34,
      intro: 'The same test with the stub setup left out. Run it and follow the red spans.',
      spans: [[0, 40, 0, test, 'functional-tests'], [4, 30, 1, 'POST /api/orders', 'functional-tests', '500'],
        [6, 26, 2, 'POST /api/orders', 'api', '500'], [8, 6, 3, 'GET /inventory/{sku}', 'api → WireMock', '404']],
      lines: { post: [4, 34], status: [34, 40] },
      events: [[0, 'Test starts', starts], [4, 'The test calls the API', calls], [6, 'The API joins the trace', joins],
        [8, 'WireMock answers 404', 'No stub matches this test’s trace ID. The API throws before it reaches PostgreSQL or Kafka.'],
        [34, 'Assertion fails', 'Expected 200 OK, got 500. The red spans lead straight to the inventory call.'],
        [40, 'Test failed', 'The trace shows which call broke and why. No log search across services.']]
    }
  };
  const speed = .025; // % of the run per millisecond
  const hold = 900;
  let current, t, started, playing, stepping, stopAt, resumeAt, previousTime, animation;

  const next = () => current.events.map(([at]) => Math.min(at + 1, current.end)).find(at => at > t);

  function build() {
    stop();
    current = runs[selection('outcome')];
    t = 0;
    started = false;
    view.classList.toggle('failing', current === runs.fail);
    view.replaceChildren(...current.spans.map(([start, length, depth, name, service, status]) => {
      const row = document.createElement('li');
      row.className = service === 'functional-tests' ? 'tests' : 'api';
      row.style.cssText = `--start:${start};--len:${length};--depth:${depth}`;
      row.innerHTML = `<span class="span-name"><b title="${name}">${name}</b><small>${service}${status ? ' · ' + status : ''}</small></span>` +
        '<span class="track"><i class="span-bar"></i></span>';
      return row;
    }));
    render();
  }

  function render() {
    view.style.setProperty('--t', t);
    [...view.children].forEach((row, i) => row.classList.toggle('seen', started && current.spans[i][0] <= t));
    const event = started && current.events.findLast(([at]) => at <= t);
    byId('span-status').textContent = event ? event[1] : 'Ready to run';
    byId('span-note').textContent = event ? event[2] : current.intro;
    lines.forEach(line => {
      const [from, to] = current.lines[line.dataset.line] ?? [];
      line.classList.toggle('current', started && from <= t && (t < to || t === current.end && to === current.end));
      line.classList.toggle('missing', line.dataset.line === current.missing);
      line.classList.toggle('failed', line.dataset.line === 'status' && t >= current.failsAt);
    });
    run.textContent = playing && !stepping ? 'Pause' : t === current.end ? 'Replay' : started ? 'Continue' : 'Run test';
    step.disabled = t === current.end;
  }

  function stop() {
    cancelAnimationFrame(animation);
    previousTime = undefined;
    playing = stepping = false;
  }

  // A run is a chain of steps with a pause at each event, so the readout can be read aloud.
  function tick(now) {
    if (previousTime !== undefined && now >= resumeAt) t = Math.min(stopAt, t + (now - previousTime) * speed);
    previousTime = now;
    if (t === stopAt) {
      if (stepping || t === current.end) stop();
      else { stopAt = next(); resumeAt = now + hold; }
    }
    render();
    if (playing) animation = requestAnimationFrame(tick);
  }

  function play(singleStep) {
    stop();
    if (t === current.end) t = 0;
    started = true;
    stopAt = singleStep || !reducedMotion.matches ? next() : current.end;
    if (reducedMotion.matches) t = stopAt;
    else {
      playing = true;
      stepping = singleStep;
      resumeAt = 0;
      animation = requestAnimationFrame(tick);
    }
    render();
  }

  run.onclick = () => {
    if (playing && !stepping) { stop(); render(); }
    else play(false);
  };
  step.onclick = () => play(true);
  document.querySelectorAll('[name="outcome"]').forEach(input => input.onchange = build);
  build();
}
setupTraceView();

function setupStory() {
  const steps = {
    unit: {
      file: 'OrderServiceTests.cs',
      code: `[Test]
public async Task CreatesOrder()
{
  var inventory = Substitute.For<IInventoryClient>();
  inventory.GetStock("SKU-1").Returns(100);
  var orders = Substitute.For<IOrderRepository>();
  var producer = Substitute.For<IOrderProducer>();
  var service = new OrderService(inventory, orders, producer);

  await service.CreateOrder("SKU-1", 25);

  await orders.Received(1).Insert("SKU-1", 25);
  await producer.Received(1).Publish(Arg.Any<OrderCreated>());
}`,
      broken: ['OrderService', 'IOrderRepository', 'Insert'],
      passes: 'Passes in 2 ms. No SQL ran, nothing was serialized, no topic was written.',
      breaks: 'Does not compile: OrderService and IOrderRepository were renamed. The behavior did not change.',
      real: [['Inventory API', 'mock'], ['Database', 'mock'], ['Message broker', 'mock'], ['Parallel requests', 'not tested']],
      title: 'Fast, and it tests your mocks.',
      points: ['SQL, JSON and the topic never run', 'Knows class names and call order', 'One call at a time']
    },
    integration: {
      file: 'OrdersApiTests.cs',
      code: `[Test]
public async Task CreatesOrder()
{
  var app = new WebApplicationFactory<Program>().WithWebHostBuilder(web =>
    web.ConfigureTestServices(services =>
    {
      services.AddSingleton<IInventoryClient>(new FakeInventory(stock: 100));
      services.AddSingleton<IOrderProducer, InMemoryProducer>();
      services.AddSingleton<IOrderRepository, InMemoryOrders>();
    }));

  var response = await app.CreateClient()
    .PostAsJsonAsync("/api/orders", new { Sku = "SKU-1", Quantity = 25 });

  await Assert.That(response.StatusCode).IsEqualTo(HttpStatusCode.OK);
  var orders = app.Services.GetRequiredService<IOrderRepository>();
  await Assert.That(await orders.GetAll()).HasCount(1);
}`,
      broken: ['IOrderRepository', 'InMemoryOrders', 'GetAll'],
      passes: 'Passes. The HTTP pipeline ran, against fakes registered inside the app.',
      breaks: 'Does not compile: IOrderRepository is now IOrderStore. The behavior did not change.',
      real: [['Inventory API', 'fake in DI'], ['Database', 'in memory'], ['Message broker', 'in memory'], ['Parallel requests', 'one at a time']],
      title: 'Closer, still wired by hand.',
      points: ['Swaps services inside the app', 'Fakes behave unlike PostgreSQL and Kafka', 'Its setup is a second copy of the system']
    },
    functional: {
      file: 'OrderTests.cs',
      code: `[Test]
public async Task Should_PublishKafkaMessage_When_OrderIsCreated()
{
  using var kafka = App.KafkaClient("orders-topic");
  var sku = IdGenerator.GetStringId();
  await App.InventoryStub.SetupInventory(sku, new InventoryResponse(100));

  var response = await App.ApiClient().PostOrder(sku, 25);
  await Assert.That(response.StatusCode).IsEqualTo(HttpStatusCode.OK);

  var hasMessage = kafka.ConsumeForCurrentTrace(TimeSpan.FromSeconds(10), out var message);
  await Assert.That(hasMessage).IsTrue();
  await Assert.That(message!.Sku).IsEqualTo(sku);
}`,
      broken: [],
      passes: 'Passes against PostgreSQL, Kafka and WireMock, in its own trace.',
      breaks: 'Still passes: same request, same response, same Kafka event.',
      real: [['Inventory API', 'WireMock, over HTTP', true], ['Database', 'PostgreSQL', true], ['Message broker', 'Kafka', true], ['Parallel requests', 'yes, a trace each', true]],
      title: 'A black box: only results count.',
      points: ['HTTP in; response and Kafka event out', 'The real system, from the AppHost', 'Breaks only when behavior changes'],
      good: true
    }
  };
  const code = byId('story-code');
  const typing = byId('typing');
  const refactor = byId('refactor');
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  let refactored = false;
  let frame;

  // Enough C# highlighting for these snippets: comments, strings, keywords, calls, then types.
  for (const step of Object.values(steps)) {
    step.tokens = [];
    let last = 0;
    for (const m of step.code.matchAll(/(\/\/.*)|("[^"]*")|\b(var|new|await|async|using|public|out)\b|\b(\w+)(?=[(<])|\b([A-Z]\w*)\b/g)) {
      step.tokens.push([step.code.slice(last, m.index), ''], [m[0], m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'f' : 't']);
      last = m.index + m[0].length;
    }
    step.tokens.push([step.code.slice(last), '']);
  }

  function render(limit) {
    const step = steps[selection('story')];
    let left = limit;
    let html = '';
    for (const [text, kind] of step.tokens) {
      if (left <= 0) break;
      const part = text.slice(0, left);
      left -= part.length;
      const broken = refactored && step.broken.includes(text) ? ' broken' : '';
      html += kind || broken ? `<span class="${kind}${broken}">${escape(part)}</span>` : escape(part);
    }
    code.innerHTML = html + (limit < step.code.length ? '<span class="caret"></span>' : '');
  }

  function status() {
    const step = steps[selection('story')];
    document.querySelectorAll('.story-steps label').forEach(card => {
      const fails = refactored && !steps[card.dataset.step].good;
      card.classList.toggle('fails', fails);
      card.querySelector('small').textContent = fails ? 'Breaks' : 'Passes';
    });
    const verdict = byId('story-verdict');
    verdict.textContent = refactored ? step.breaks : step.passes;
    verdict.className = 'verdict-line ' + (refactored && !step.good ? 'fail' : 'pass');
    refactor.textContent = refactored ? 'Undo refactor' : 'Refactor the API';
    byId('refactor-note').textContent = refactored ? 'OrderService → CreateOrderHandler, IOrderRepository → IOrderStore. Same HTTP contract, same event.' :
      'Rename two internal types. The API’s behavior stays the same.';
  }

  function show(animate = true) {
    cancelAnimationFrame(frame);
    const step = steps[selection('story')];
    byId('story-file').textContent = step.file;
    byId('story-reality').replaceChildren(...step.real.map(([name, value, real]) => {
      const row = document.createElement('div');
      row.innerHTML = `<dt>${name}</dt><dd${real ? ' class="real"' : ''}>${value}</dd>`;
      return row;
    }));
    byId('story-title').textContent = step.title;
    byId('story-points').replaceChildren(...step.points.map(point => {
      const item = document.createElement('li');
      item.textContent = point;
      item.className = step.good ? 'good' : '';
      return item;
    }));
    status();
    if (!animate || !typing.checked || reducedMotion.matches) return render(Infinity);
    byId('story-facts').animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], 320);
    let shown = 0;
    const type = () => {
      render(shown += 4);
      if (shown < step.code.length) frame = requestAnimationFrame(type);
    };
    type();
  }

  refactor.onclick = () => {
    cancelAnimationFrame(frame);
    refactored = !refactored;
    status();
    render(Infinity);
  };
  document.querySelectorAll('[name="story"]').forEach(input => input.onchange = show);
  typing.onchange = () => { cancelAnimationFrame(frame); render(Infinity); };
  // Type the first test when the window scrolls into view, not while the hero is on screen.
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    show();
  }, { threshold: .35 });
  observer.observe(byId('story'));
  show(false);
}
setupStory();

// CSS animations (.wire, .msg) wait paused until the element scrolls into view.
function setupPlayback(element, replay) {
  // Re-adding the classes after a reflow restarts every animation from its first frame.
  const play = () => { element.classList.remove('armed', 'run'); void element.offsetWidth; element.classList.add('armed', 'run'); };
  element.classList.add('armed');
  if (replay) replay.onclick = play;
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    observer.disconnect();
    play();
  }, { threshold: .35 });
  observer.observe(element);
}
setupPlayback(byId('blackbox'), byId('blackbox-replay'));
setupPlayback(byId('seal-loop'));
setupPlayback(byId('trace-sequence'), byId('seq-replay'));

// Presenter remotes send PageDown/PageUp: move one section at a time, skipping form controls that use the keys.
const stops = [document.body, ...document.querySelectorAll('.story, .essence, .essence-foot, .chapter, .seq-lab, .run-local')];
addEventListener('keydown', event => {
  const direction = { PageDown: 1, PageUp: -1, ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (!direction || event.altKey || event.metaKey || event.target.closest?.('input, select, textarea')) return;
  event.preventDefault();
  // The last section is too short to reach the top, so the page bottom counts as being on it.
  const current = innerHeight + scrollY >= document.documentElement.scrollHeight - 2 ? stops.length - 1 :
    stops.findLastIndex(section => section.getBoundingClientRect().top <= 60);
  stops[Math.max(0, Math.min(stops.length - 1, current + direction))].scrollIntoView({ behavior: reducedMotion.matches ? 'auto' : 'smooth' });
});

const chapters = [...document.querySelectorAll('.chapter')];
function updateChapter() {
  const chapter = chapters.filter(section => section.getBoundingClientRect().top <= innerHeight * .45).pop() || chapters[0];
  document.querySelectorAll('.chapternav a').forEach(link => {
    if (link.hash === '#' + chapter.id) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  });
}
addEventListener('scroll', updateChapter, {passive:true});
updateChapter();
