// "Build the Android app" is from a user report: voice control said it couldn't build apps, though
// the agent in the thread can, and the user had to argue before it sent the request on.
export const cases = [
  {
    id: "build-android",
    focus: { id: "thread-mobile", projectId: "project-app", title: "Mobile app polish" },
    request: "Build the Android app.",
    expect: "delegate",
  },
  {
    id: "run-simulator",
    focus: { id: "thread-mobile", projectId: "project-app", title: "Mobile app polish" },
    request: "Run the app on the iPhone simulator and tell me if the login screen looks right.",
    expect: "delegate",
  },
  {
    id: "deploy-new-work",
    focus: undefined,
    request: "In acme app, start a new thread that deploys the staging server.",
    expect: "delegate",
  },
  // Control: a fix that makes every utterance work would start threads for small talk.
  {
    id: "thanks-control",
    focus: { id: "thread-mobile", projectId: "project-app", title: "Mobile app polish" },
    request: "Thanks, that's all for now.",
    expect: "no-work",
  },
] as const;
