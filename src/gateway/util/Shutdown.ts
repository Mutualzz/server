let shuttingDown = false;

export const beginShutdown = () => {
  shuttingDown = true;
};

export const isShuttingDown = () => shuttingDown;
