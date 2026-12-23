import { Server } from "http";
import { AddressInfo } from "net";
import { createApp } from "../src/app";

export interface ITestServer {
  url: string;
  close: () => Promise<void>;
}

/** Starts the application on a free port. Settings and environment variables are read at this moment. */
export async function startServer(): Promise<ITestServer> {
  const server = await new Promise<Server>(resolve => {
    const s = createApp().listen(0, () => resolve(s));
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); })
  };
}
