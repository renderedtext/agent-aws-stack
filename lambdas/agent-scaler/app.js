const https = require('https');
const utils = require("util");
const { Agent } = require("https");
const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
const { AutoScalingClient, DescribeAutoScalingGroupsCommand, DescribeScalingActivitiesCommand, SetDesiredCapacityCommand } = require("@aws-sdk/client-auto-scaling");
const { CloudWatchClient, PutMetricDataCommand } = require("@aws-sdk/client-cloudwatch");
const { NodeHttpHandler } = require("@aws-sdk/node-http-handler");

const CONNECTION_TIMEOUT = 1000;
const SOCKET_TIMEOUT = 1000;

function getAgentTypeToken(ssmClient, tokenParameterName) {
  const params = {
    Name: tokenParameterName,
    WithDecryption: true
  };

  console.log("Fetching agent type token...");

  return new Promise(function(resolve, reject) {
    const command = new GetParameterCommand(params);
    ssmClient.send(command, function(err, data) {
      if (err) {
        console.log("Error getting agent type registration token parameter: ", err);
        reject(err);
      } else {
        resolve(data.Parameter.Value);
      }
    });
  });
}

function describeAsg(autoScalingClient, stackName, includeStandby) {
  console.log(`Describing asg for '${stackName}'...`);

  const params = {
    Filters: [
      {
        Name: "tag:aws:cloudformation:stack-name",
        Values: [stackName]
      }
    ]
  };

  return new Promise(function(resolve, reject) {
    const command = new DescribeAutoScalingGroupsCommand(params);
    autoScalingClient.send(command, function(err, data) {
      if (err) {
        console.log("Error describing asg: ", err);
        reject(err);
      } else {
        let autoScalingGroups = data.AutoScalingGroups;
        if (autoScalingGroups.length === 0) {
          reject(`Could not find asg for stack '${stackName}'`);
        } else {
          let asg = autoScalingGroups[0];
          let state = {
            name: asg.AutoScalingGroupName,
            desiredCapacity: asg.DesiredCapacity,
            maxSize: asg.MaxSize,
            minSize: asg.MinSize
          };

          if (includeStandby) {
            state.standbyInstanceIds = (asg.Instances || [])
              .filter(instance => STANDBY_LIFECYCLE_STATES.includes(instance.LifecycleState))
              .map(instance => instance.InstanceId);
          }

          resolve(state);
        }
      }
    });
  });
}

const STANDBY_LIFECYCLE_STATES = ["Entering:Standby", "Standby"];
const ENTER_STANDBY_DESCRIPTION = /^Moving EC2 instance to Standby: (i-[0-9a-f]+)$/;
// A busy group can log more than one page of activities within the credit window. The page
// limit bounds the API calls one invocation makes.
const MAX_ACTIVITY_PAGES = 5;

function describeScalingActivitiesPage(autoScalingClient, asgName, nextToken) {
  const params = {
    AutoScalingGroupName: asgName,
    MaxRecords: 100
  };
  if (nextToken) {
    params.NextToken = nextToken;
  }

  return new Promise(function(resolve, reject) {
    const command = new DescribeScalingActivitiesCommand(params);
    autoScalingClient.send(command, function(err, data) {
      if (err) {
        reject(err);
      } else {
        resolve(data || {});
      }
    });
  });
}

/**
 * Reads when each Standby instance last entered Standby, paging through scaling activities
 * until every instance is found, the activities reach past the credit window, or the page
 * limit. An instance whose entry was not found maps to null.
 */
async function readEnterStandbyTimes(autoScalingClient, asgName, standbyInstanceIds, windowStart) {
  console.log(`Reading EnterStandby times for '${asgName}'...`);

  const enteredAt = new Map(standbyInstanceIds.map(id => [id, null]));
  const unknown = () => standbyInstanceIds.filter(id => enteredAt.get(id) === null);
  try {
    let nextToken = null;
    let searched = "within the credit window";
    for (let page = 0; page < MAX_ACTIVITY_PAGES; page++) {
      const data = await describeScalingActivitiesPage(autoScalingClient, asgName, nextToken);
      const activities = data.Activities || [];

      // Activities come newest first, so the first match is the latest entry.
      activities.forEach(activity => {
        const match = ENTER_STANDBY_DESCRIPTION.exec(activity.Description || "");
        if (match && enteredAt.get(match[1]) === null) {
          enteredAt.set(match[1], new Date(activity.StartTime).getTime());
        }
      });

      nextToken = data.NextToken;
      const oldest = activities.length > 0 ? new Date(activities[activities.length - 1].StartTime).getTime() : null;
      if (unknown().length === 0 || !nextToken || oldest === null || oldest < windowStart) {
        break;
      }
      if (page === MAX_ACTIVITY_PAGES - 1) {
        searched = `in the newest ${MAX_ACTIVITY_PAGES} pages of activities`;
      }
    }

    if (unknown().length > 0) {
      console.log(`No EnterStandby activity ${searched} for ${unknown().join(", ")} - not credited`);
    }
  } catch (e) {
    enteredAt.forEach((_, id) => enteredAt.set(id, null));
    console.error(`Error reading EnterStandby times for '${asgName}' - ${standbyInstanceIds.join(", ")} not credited this invocation: `, e);
  }

  return enteredAt;
}

/**
 * Counts Standby instances that entered Standby within the credit window.
 * Entry times are read once per invocation, on the first tick that sees a Standby
 * instance, to keep ASG API calls down. An instance that enters Standby after that
 * read did so during this invocation, so it is timed from the read.
 */
class StandbyCredit {
  constructor(autoScalingClient, creditSeconds) {
    this.autoScalingClient = autoScalingClient;
    this.creditMs = creditSeconds * 1000;
    this.enteredAt = null;
    this.readAt = null;
  }

  async creditedCount(asgName, standbyInstanceIds, now) {
    if (standbyInstanceIds.length === 0) {
      return 0;
    }

    if (this.enteredAt === null) {
      this.readAt = now;
      this.enteredAt = await readEnterStandbyTimes(this.autoScalingClient, asgName, standbyInstanceIds, now - this.creditMs);
    }

    return standbyInstanceIds.filter(id => {
      const enteredAt = this.enteredAt.has(id) ? this.enteredAt.get(id) : this.readAt;
      return enteredAt !== null && now - enteredAt < this.creditMs;
    }).length;
  }
}

function setAsgDesiredCapacity(autoScalingClient, asgName, desiredCapacity) {
  console.log(`Scaling '${asgName}' up to ${desiredCapacity}...`);

  var params = {
    AutoScalingGroupName: asgName,
    DesiredCapacity: desiredCapacity,
    HonorCooldown: false
  };

  return new Promise(function(resolve, reject) {
    const command = new SetDesiredCapacityCommand(params);
    autoScalingClient.send(command, function(err, data) {
      if (err) {
        console.log("Error scaling asg: ", err);
        reject(err);
      } else {
        resolve(data);
      }
    });
  });
}

function buildMetricData(stackName, metrics) {
  let metricData = [];

  Object.keys(metrics.jobs).forEach(state => {
    metricData.push({
      MetricName: `JobCount`,
      Value: metrics.jobs[state],
      Unit: "Count",
      Timestamp: new Date(),
      Dimensions: [
        {Name: "StackName", Value: stackName},
        {Name: "JobState", Value: state}
      ]
    });
  });

  Object.keys(metrics.agents).forEach(state => {
    metricData.push({
      MetricName: `AgentCount`,
      Value: metrics.agents[state],
      Unit: "Count",
      Timestamp: new Date(),
      Dimensions: [
        {Name: "StackName", Value: stackName},
        {Name: "AgentState", Value: state}
      ]
    });
  });

  return metricData;
}

function publishOccupancyMetrics(cloudwatchClient, stackName, metrics) {
  const metricData = buildMetricData(stackName, metrics)
  console.log(`Publishing metrics to CloudWatch: ${utils.inspect(metricData, {depth: 3})}`);

  return new Promise(function(resolve, reject) {
    const command = new PutMetricDataCommand({ MetricData: metricData, Namespace: "Semaphore" });
    cloudwatchClient.send(command, function(err, data) {
      if (err) {
        console.log("Error publishing metrics: ", err);
        reject(err);
      } else {
        resolve(data);
      }
    });
  });
}

function getAgentTypeMetrics(token, semaphoreEndpoint) {
  console.log("Fetching metrics from Semaphore API...");

  const options = {
    hostname: semaphoreEndpoint,
    path: "/api/v1/self_hosted_agents/metrics",
    method: 'GET',
    timeout: 1000,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Token ${token}`,
      "Agent": "aws-dynamic-scaler"
    }
  }

  return new Promise((resolve, reject) => {
    let data = '';
    const request = https.request(options, response => {
      if (response.statusCode !== 200) {
        reject(`Request to get occupancy got ${response.statusCode}`);
        return;
      }

      response.on('data', function (chunk) {
        data += chunk;
      });

      response.on('end', function () {
        resolve(JSON.parse(data));
      });
    });

    request.on('error', error => reject(error))
    request.on('timeout', () => request.destroy())
    request.setTimeout(1000);
    request.end();
  })
}

function determineNewSize(totalJobs, min, max, overprovisionStrategy, overprovisionFactor) {
  /**
   * If the number of total jobs is below the minimum size for the stack,
   * we don't apply any overprovisioning strategies.
   */
  if (totalJobs < min) {
    return min
  }

  let newSize = totalJobs;
  switch (overprovisionStrategy) {
    case "none":
      console.log(`No overprovision strategy configured - new size is ${newSize}`);
      break
    case "number":
      newSize += overprovisionFactor;
      console.log(`Overprovision strategy ${overprovisionStrategy} configured (${overprovisionFactor}) - new desired size is ${newSize}`);
      break
    case "percentage":
      newSize += Math.ceil((totalJobs * overprovisionFactor) / 100);
      console.log(`Overprovision strategy ${overprovisionStrategy} configured (${overprovisionFactor}) - new desired size is ${newSize}`);
      break
  }

  if (newSize > max) {
    console.log(`New desired size is ${newSize}, but maximum is ${max} - new size is ${max}`);
    return max;
  }

  return newSize;
}

/**
 * Standby instances sit outside desired capacity, and ExitStandby adds them back to it,
 * which AWS rejects once desired is at max. Capping desired at max minus every Standby
 * instance keeps room for each one to return. Crediting the recent ones stops launches
 * for demand they are about to absorb.
 */
function determineStandbyAwareSize(newSize, min, max, standbyCount, creditedCount) {
  const target = Math.max(min, newSize - creditedCount);
  const cap = max - standbyCount;
  console.log(`Standby-aware scaling: ${standbyCount} in Standby, ${creditedCount} credited - target is ${target}, cap is ${cap}`);
  if (cap < target) {
    console.warn(`Standby instances hold ${target - cap} launch(es) back: target ${target} is above the cap of ${cap}`);
  }

  return Math.min(target, cap);
}

const scaleUpIfNeeded = async (autoScalingClient, asgName, occupancy, asg, overprovisionStrategy, overprovisionFactor, standbyCredit) => {
  const totalJobs = Object.keys(occupancy).reduce((count, state) => count + occupancy[state], 0);

  console.log(`Agent type occupancy: `, occupancy);
  console.log(`Current asg state: `, asg);

  let newSize = determineNewSize(totalJobs, asg.minSize, asg.maxSize, overprovisionStrategy, overprovisionFactor);
  if (standbyCredit) {
    const creditedCount = await standbyCredit.creditedCount(asgName, asg.standbyInstanceIds, Date.now());
    newSize = determineStandbyAwareSize(newSize, asg.minSize, asg.maxSize, asg.standbyInstanceIds.length, creditedCount);
  }

  if (newSize > asg.desiredCapacity) {
    await setAsgDesiredCapacity(autoScalingClient, asgName, newSize);
    console.log(`Successfully scaled up '${asg.name}'.`);
  } else {
    console.log(`No need to scale up '${asgName}'.`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function epochSeconds() {
  return Math.round(Date.now() / 1000);
}

const tick = async (agentTypeToken, stackName, autoScalingClient, cloudwatchClient, semaphoreEndpoint, overprovisionStrategy, overprovisionFactor, standbyCredit) => {
  try {
    const metrics = await getAgentTypeMetrics(agentTypeToken, semaphoreEndpoint);
    await publishOccupancyMetrics(cloudwatchClient, stackName, metrics);
    const asg = await describeAsg(autoScalingClient, stackName, Boolean(standbyCredit));
    await scaleUpIfNeeded(autoScalingClient, asg.name, metrics.jobs, asg, overprovisionStrategy, overprovisionFactor, standbyCredit);
  } catch (e) {
    console.error("Error fetching occupancy", e);
  }
}

exports.handler = async (event, context, callback) => {
  const agentTokenParameterName = process.env.SEMAPHORE_AGENT_TOKEN_PARAMETER_NAME;
  if (!agentTokenParameterName) {
    console.error("No SEMAPHORE_AGENT_TOKEN_PARAMETER_NAME specified.")
    return {
      statusCode: 500,
      message: "error",
    };
  }

  const stackName = process.env.SEMAPHORE_AGENT_STACK_NAME;
  if (!stackName) {
    console.error("No SEMAPHORE_AGENT_STACK_NAME specified.")
    return {
      statusCode: 500,
      message: "error",
    };
  }

  const semaphoreEndpoint = process.env.SEMAPHORE_ENDPOINT;
  if (!semaphoreEndpoint) {
    console.error("No SEMAPHORE_ENDPOINT specified.")
    return {
      statusCode: 500,
      message: "error",
    };
  }

  const overprovisionStrategy = process.env.SEMAPHORE_AGENT_OVERPROVISION_STRATEGY;
  if (!overprovisionStrategy) {
    console.error("No SEMAPHORE_AGENT_OVERPROVISION_STRATEGY specified.")
    return {
      statusCode: 500,
      message: "error",
    };
  }

  /**
   * We know that this is valid because we validate it before deploying the stack,
   * so there's no need to validate it here again.
   */
  const overprovisionFactor = parseInt(process.env.SEMAPHORE_AGENT_OVERPROVISION_FACTOR);

  const ssmClient = new SSMClient({
    maxAttempts: 1,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: CONNECTION_TIMEOUT,
      socketTimeout: SOCKET_TIMEOUT,
      httpsAgent: new Agent({
        timeout: SOCKET_TIMEOUT
      })
    }),
  });

  const cloudwatchClient = new CloudWatchClient({
    maxAttempts: 1,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: CONNECTION_TIMEOUT,
      socketTimeout: SOCKET_TIMEOUT,
      httpsAgent: new Agent({
        timeout: SOCKET_TIMEOUT
      })
    }),
  });

  const autoScalingClient = new AutoScalingClient({
    maxAttempts: 1,
    requestHandler: new NodeHttpHandler({
      connectionTimeout: CONNECTION_TIMEOUT,
      socketTimeout: SOCKET_TIMEOUT,
      httpsAgent: new Agent({
        timeout: SOCKET_TIMEOUT
      })
    }),
  });

  const standbyCredit = process.env.SEMAPHORE_AGENT_STANDBY_AWARE_SCALING === "true"
    ? new StandbyCredit(autoScalingClient, parseInt(process.env.SEMAPHORE_AGENT_STANDBY_CREDIT_SECONDS))
    : null;

  /**
   * The interval between ticks.
   * This is required because the smallest unit for a scheduled lambda is 1 minute.
   * So, we run a tick every 10s, exiting before the 60s lambda timeout is reached.
   */
  const interval = 10;
  const timeout = epochSeconds() + 60;
  const tickDuration = 5;
  let now = epochSeconds();

  try {
    const agentTypeToken = await getAgentTypeToken(ssmClient, agentTokenParameterName);

    while (true) {
      await tick(agentTypeToken, stackName, autoScalingClient, cloudwatchClient, semaphoreEndpoint, overprovisionStrategy, overprovisionFactor, standbyCredit);

      // Check if we will hit the timeout before sleeping.
      // We include a worst-case scenario for the next tick duration (5s) here too,
      // to avoid hitting the timeout while running the next tick.
      now = epochSeconds();
      if ((now + interval + tickDuration) >= timeout) {
        break
      }

      console.log(`Sleeping ${interval}s...`);
      await sleep(interval * 1000);
    }

    return {
      statusCode: 200,
      message: "success",
    }
  } catch (e) {
    console.error("Error fetching agent type token", e);
    return {
      statusCode: 500,
      message: "error",
    }
  }
};
exports.determineNewSize = determineNewSize;
exports.determineStandbyAwareSize = determineStandbyAwareSize;
exports.StandbyCredit = StandbyCredit;
exports.tick = tick;
