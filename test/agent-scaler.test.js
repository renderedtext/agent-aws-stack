const https = require("https");
const { EventEmitter } = require("events");

jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: class {},
  GetParameterCommand: class {}
}), { virtual: true });

jest.mock("@aws-sdk/client-auto-scaling", () => {
  const command = name => class {
    constructor(input) {
      this.name = name;
      this.input = input;
    }
  };

  return {
    AutoScalingClient: class {},
    DescribeAutoScalingGroupsCommand: command("DescribeAutoScalingGroups"),
    DescribeScalingActivitiesCommand: command("DescribeScalingActivities"),
    SetDesiredCapacityCommand: command("SetDesiredCapacity")
  };
}, { virtual: true });

jest.mock("@aws-sdk/client-cloudwatch", () => ({
  CloudWatchClient: class {},
  PutMetricDataCommand: class {}
}), { virtual: true });

jest.mock("@aws-sdk/node-http-handler", () => ({
  NodeHttpHandler: class {}
}), { virtual: true });

const { StandbyCredit, determineStandbyAwareSize, tick } = require("../lambdas/agent-scaler/app");

const MINUTE = 60 * 1000;
const NOW = Date.parse("2026-12-03T15:20:18Z");

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(Date, "now").mockImplementation(() => NOW);
});

// tick() logs and swallows any error, which would let a broken tick pass a "no launch" assertion.
afterEach(() => {
  expect(console.error).not.toHaveBeenCalledWith("Error fetching occupancy", expect.anything());
  jest.restoreAllMocks();
});

function mockSemaphoreJobs(jobs) {
  jest.spyOn(https, "request").mockImplementation((options, onResponse) => {
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      onResponse(response);
      response.emit("data", JSON.stringify({ jobs, agents: {} }));
      response.emit("end");
    };
    return request;
  });
}

function instances(inService, standby, enteringStandby = []) {
  return [
    ...inService.map(id => ({ InstanceId: id, LifecycleState: "InService" })),
    ...standby.map(id => ({ InstanceId: id, LifecycleState: "Standby" })),
    ...enteringStandby.map(id => ({ InstanceId: id, LifecycleState: "EnteringStandby" }))
  ];
}

// Description text as DescribeScalingActivities returns it for EnterStandby and ExitStandby.
function enterStandby(id, minutesAgo) {
  return {
    Description: `Moving EC2 instance to Standby: ${id}`,
    StartTime: new Date(NOW - minutesAgo * MINUTE)
  };
}

function exitStandby(id, minutesAgo) {
  return {
    Description: `Moving EC2 instance out of Standby: ${id}`,
    StartTime: new Date(NOW - minutesAgo * MINUTE)
  };
}

function launchFailure(minutesAgo) {
  return {
    Description: "Launching a new EC2 instance.  Status Reason: Insufficient capacity.",
    StartTime: new Date(NOW - minutesAgo * MINUTE)
  };
}

// Each page's NextToken is the index of the page after it.
function pagedActivities(pages, errorOnPage) {
  return command => {
    const page = Number(command.input.NextToken || 0);
    if (page === errorOnPage) {
      return [new Error("Rate exceeded")];
    }
    const response = { Activities: pages[page] };
    if (page + 1 < pages.length) {
      response.NextToken = String(page + 1);
    }
    return [null, response];
  };
}

function fakeAutoScaling({ min, max, desired, instances, activities = [], activitiesError = null, activitiesResponse = null, describeActivities = null }) {
  const asg = {
    AutoScalingGroupName: "test-asg",
    MinSize: min,
    MaxSize: max,
    DesiredCapacity: desired,
    Instances: instances
  };

  const calls = [];
  return {
    asg,
    calls,
    callsTo: name => calls.filter(command => command.name === name),
    send(command, callback) {
      calls.push(command);
      switch (command.name) {
        case "DescribeAutoScalingGroups":
          callback(null, { AutoScalingGroups: [asg] });
          break;
        case "DescribeScalingActivities":
          if (describeActivities) {
            callback(...describeActivities(command));
          } else {
            activitiesError ? callback(activitiesError) : callback(null, activitiesResponse || { Activities: activities });
          }
          break;
        case "SetDesiredCapacity":
          asg.DesiredCapacity = command.input.DesiredCapacity;
          callback(null, {});
          break;
      }
    }
  };
}

const cloudwatch = { send: (command, callback) => callback(null, {}) };

function runTick(autoScaling, standbyCredit, overprovisionStrategy = "none", overprovisionFactor = 0) {
  return tick("token", "test-stack", autoScaling, cloudwatch, "test.semaphoreci.com", overprovisionStrategy, overprovisionFactor, standbyCredit);
}

function desiredSetTo(autoScaling) {
  return autoScaling.callsTo("SetDesiredCapacity").map(command => command.input.DesiredCapacity);
}

describe("standby-aware scaling", () => {
  test("no launch when queued jobs fit in hosts returning from Standby", async () => {
    // 7 hosts entered Standby 4 minutes before 6 jobs queued.
    const standby = ["i-01", "i-02", "i-03", "i-04", "i-05", "i-06", "i-07"];
    const autoScaling = fakeAutoScaling({
      min: 1,
      max: 13,
      desired: 1,
      instances: instances(["i-10"], standby),
      activities: standby.map(id => enterStandby(id, 4))
    });

    mockSemaphoreJobs({ queued: 6, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
  });

  test("launches only for queued jobs beyond credited Standby hosts", async () => {
    const autoScaling = fakeAutoScaling({
      min: 1,
      max: 13,
      desired: 1,
      instances: instances(["i-10"], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 4), enterStandby("i-02", 4)]
    });

    mockSemaphoreJobs({ queued: 6, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([4]);
  });

  test("a host past the credit window is not credited", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01"]),
      activities: [enterStandby("i-01", 40)]
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([1]);
  });

  test("uses the latest EnterStandby of a host that cycled through Standby before", async () => {
    // Newest first: re-entered 2 minutes ago after an earlier 40-minute-old cycle.
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01"]),
      activities: [enterStandby("i-01", 2), exitStandby("i-01", 30), enterStandby("i-01", 40)]
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
  });

  test("a Standby host with no EnterStandby in the scaling activities is not credited", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01"]),
      activities: [exitStandby("i-99", 1)]
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
    expect(desiredSetTo(autoScaling)).toEqual([1]);
  });

  test("desired stays at or below max minus Standby hosts", async () => {
    // Raising desired past 1 would leave no room for either host to exit Standby.
    const autoScaling = fakeAutoScaling({
      min: 1,
      max: 3,
      desired: 1,
      instances: instances(["i-10"], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 40), enterStandby("i-02", 40)]
    });

    mockSemaphoreJobs({ queued: 3, running: 1 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
    expect(autoScaling.asg.DesiredCapacity).toBeLessThanOrEqual(1);
  });

  test("the cap counts uncredited Standby hosts too", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 1,
      instances: instances(["i-10"], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 90), enterStandby("i-02", 90)]
    });

    mockSemaphoreJobs({ queued: 10, running: 1 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([3]);
  });

  test("credit does not take the target below min", async () => {
    const autoScaling = fakeAutoScaling({
      min: 5,
      max: 20,
      desired: 5,
      instances: instances(["i-10", "i-11", "i-12", "i-13", "i-14"], ["i-01", "i-02", "i-03"]),
      activities: [enterStandby("i-01", 5), enterStandby("i-02", 5), enterStandby("i-03", 5)]
    });

    mockSemaphoreJobs({ queued: 1, running: 5 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
    expect(autoScaling.asg.DesiredCapacity).toBe(5);
    expect(determineStandbyAwareSize(6, 5, 20, 3, 3)).toBe(5);
  });

  test("a cap below min leaves desired alone", async () => {
    const autoScaling = fakeAutoScaling({
      min: 3,
      max: 4,
      desired: 3,
      instances: instances(["i-10", "i-11", "i-12"], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 5), enterStandby("i-02", 5)]
    });

    mockSemaphoreJobs({ queued: 6, running: 3 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
    expect(autoScaling.asg.DesiredCapacity).toBe(3);
    expect(determineStandbyAwareSize(4, 3, 4, 2, 2)).toBe(2);
  });

  test("never lowers desired", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 4,
      instances: instances(["i-10", "i-11", "i-12", "i-13"], ["i-01", "i-02", "i-03"]),
      activities: ["i-01", "i-02", "i-03"].map(id => enterStandby(id, 2))
    });

    mockSemaphoreJobs({ queued: 0, running: 1 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
    expect(autoScaling.asg.DesiredCapacity).toBe(4);
  });

  test("a failed activity read credits no host and still caps desired", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01", "i-02"]),
      activitiesError: new Error("Rate exceeded")
    });

    mockSemaphoreJobs({ queued: 10, running: 0 });
    const standbyCredit = new StandbyCredit(autoScaling, 1800);
    await runTick(autoScaling, standbyCredit);
    await runTick(autoScaling, standbyCredit);

    expect(desiredSetTo(autoScaling)).toEqual([3]);
    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
  });

  test("an activity response without Activities credits no host and still caps desired", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01", "i-02"]),
      activitiesResponse: {}
    });

    mockSemaphoreJobs({ queued: 10, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([3]);
  });

  test("a host entering Standby is credited", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], [], ["i-01"]),
      activities: [enterStandby("i-01", 0)]
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
  });

  test("the cap counts hosts entering Standby", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 1,
      instances: instances(["i-10"], ["i-01"], ["i-02"]),
      activities: [enterStandby("i-01", 90), enterStandby("i-02", 90)]
    });

    mockSemaphoreJobs({ queued: 10, running: 1 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([3]);
  });

  test.each([
    { creditSeconds: 1800, minutesAgo: 29, expected: [] },
    { creditSeconds: 1800, minutesAgo: 30, expected: [1] },
    { creditSeconds: 1800, minutesAgo: 31, expected: [1] },
    { creditSeconds: 2400, minutesAgo: 39, expected: [] },
    { creditSeconds: 2400, minutesAgo: 41, expected: [1] }
  ])("credit window edge: %o", async ({ creditSeconds, minutesAgo, expected }) => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 5,
      desired: 0,
      instances: instances([], ["i-01"]),
      activities: [enterStandby("i-01", minutesAgo)]
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, creditSeconds));

    expect(desiredSetTo(autoScaling)).toEqual(expected);
  });

  test("credits Standby hosts after overprovisioning", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 20,
      desired: 0,
      instances: instances([], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 2), enterStandby("i-02", 2)]
    });

    mockSemaphoreJobs({ queued: 4, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800), "number", 2);

    expect(desiredSetTo(autoScaling)).toEqual([4]);
  });
});

describe("standby-aware scaling API calls", () => {
  test("reads scaling activities at most once across the ticks of an invocation", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01"]),
      activities: [enterStandby("i-01", 2)]
    });
    const standbyCredit = new StandbyCredit(autoScaling, 1800);

    mockSemaphoreJobs({ queued: 1, running: 0 });
    for (let i = 0; i < 6; i++) {
      await runTick(autoScaling, standbyCredit);
    }

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
    expect(autoScaling.callsTo("DescribeScalingActivities")[0].input).toEqual({
      AutoScalingGroupName: "test-asg",
      MaxRecords: 100
    });
  });

  test("does not read scaling activities while no instance is in Standby", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances(["i-10"], [])
    });
    const standbyCredit = new StandbyCredit(autoScaling, 1800);

    mockSemaphoreJobs({ queued: 3, running: 0 });
    for (let i = 0; i < 6; i++) {
      await runTick(autoScaling, standbyCredit);
    }

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(0);
    expect(desiredSetTo(autoScaling)).toEqual([3]);
  });

  test("reads scaling activities on the first tick that sees a Standby host", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 1,
      instances: instances(["i-01"], []),
      activities: [enterStandby("i-01", 0)]
    });
    const standbyCredit = new StandbyCredit(autoScaling, 1800);

    mockSemaphoreJobs({ queued: 0, running: 1 });
    await runTick(autoScaling, standbyCredit);
    await runTick(autoScaling, standbyCredit);
    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(0);

    autoScaling.asg.Instances = instances([], ["i-01"]);
    autoScaling.asg.DesiredCapacity = 0;
    for (let i = 0; i < 4; i++) {
      await runTick(autoScaling, standbyCredit);
    }

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
    expect(desiredSetTo(autoScaling)).toEqual([]);
  });

  test("credits a host that enters Standby after the activity read without reading again", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 1,
      instances: instances(["i-02"], ["i-01"]),
      activities: [enterStandby("i-01", 2)]
    });
    const standbyCredit = new StandbyCredit(autoScaling, 1800);

    mockSemaphoreJobs({ queued: 0, running: 1 });
    await runTick(autoScaling, standbyCredit);

    autoScaling.asg.Instances = instances([], ["i-01", "i-02"]);
    autoScaling.asg.DesiredCapacity = 0;
    mockSemaphoreJobs({ queued: 2, running: 0 });
    await runTick(autoScaling, standbyCredit);

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
    expect(desiredSetTo(autoScaling)).toEqual([]);
  });
});

describe("standby-aware scaling activity pages", () => {
  const fullPage = minutesAgo => Array.from({ length: 100 }, () => launchFailure(minutesAgo));

  test("credits a host whose EnterStandby is on a later page", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01"]),
      describeActivities: pagedActivities([fullPage(1), [enterStandby("i-01", 10)]])
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(desiredSetTo(autoScaling)).toEqual([]);
    expect(autoScaling.callsTo("DescribeScalingActivities").map(command => command.input)).toEqual([
      { AutoScalingGroupName: "test-asg", MaxRecords: 100 },
      { AutoScalingGroupName: "test-asg", MaxRecords: 100, NextToken: "1" }
    ]);
  });

  test("stops reading once every Standby host is found", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01"]),
      describeActivities: pagedActivities([[enterStandby("i-01", 2), ...fullPage(3)], fullPage(4)])
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
  });

  test("stops reading once a page reaches past the credit window", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01"]),
      describeActivities: pagedActivities([[...fullPage(1), launchFailure(31)], fullPage(32)])
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(1);
    expect(desiredSetTo(autoScaling)).toEqual([1]);
  });

  test("reads at most five pages", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01"]),
      describeActivities: pagedActivities([...Array(5).fill(fullPage(1)), [enterStandby("i-01", 2)]])
    });

    mockSemaphoreJobs({ queued: 1, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(5);
    expect(desiredSetTo(autoScaling)).toEqual([1]);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("in the newest 5 pages of activities for i-01"));
  });

  test("a failed read of a later page credits no host", async () => {
    const autoScaling = fakeAutoScaling({
      min: 0,
      max: 10,
      desired: 0,
      instances: instances([], ["i-01", "i-02"]),
      describeActivities: pagedActivities([[enterStandby("i-01", 2), ...fullPage(3)], fullPage(4)], 1)
    });

    mockSemaphoreJobs({ queued: 2, running: 0 });
    await runTick(autoScaling, new StandbyCredit(autoScaling, 1800));

    expect(autoScaling.callsTo("DescribeScalingActivities")).toHaveLength(2);
    expect(desiredSetTo(autoScaling)).toEqual([2]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("not credited this invocation"), expect.any(Error));
  });
});

describe("standby-aware scaling disabled", () => {
  // Expected sizes are what the scaler set for these jobs before standby-aware scaling existed.
  const cases = [
    { min: 0, max: 5, desired: 0, jobs: { queued: 3, running: 0 }, strategy: "none", factor: 0, expected: [3] },
    { min: 1, max: 13, desired: 1, jobs: { queued: 6, running: 0 }, strategy: "none", factor: 0, expected: [6] },
    { min: 1, max: 3, desired: 1, jobs: { queued: 3, running: 1 }, strategy: "none", factor: 0, expected: [3] },
    { min: 0, max: 20, desired: 2, jobs: { queued: 4, running: 2 }, strategy: "number", factor: 2, expected: [8] },
    { min: 0, max: 20, desired: 2, jobs: { queued: 4, running: 2 }, strategy: "percentage", factor: 50, expected: [9] },
    { min: 5, max: 10, desired: 5, jobs: { queued: 1, running: 1 }, strategy: "none", factor: 0, expected: [] }
  ];

  test.each(cases)("sizes on jobs alone and ignores Standby: %o", async ({ min, max, desired, jobs, strategy, factor, expected }) => {
    const autoScaling = fakeAutoScaling({
      min,
      max,
      desired,
      instances: instances(["i-10"], ["i-01", "i-02"]),
      activities: [enterStandby("i-01", 2), enterStandby("i-02", 2)]
    });

    mockSemaphoreJobs(jobs);
    await runTick(autoScaling, null, strategy, factor);

    expect(desiredSetTo(autoScaling)).toEqual(expected);
    expect(autoScaling.calls.map(command => command.name)).toEqual(
      ["DescribeAutoScalingGroups", ...expected.map(() => "SetDesiredCapacity")]
    );
  });
});
