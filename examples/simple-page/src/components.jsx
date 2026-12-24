import { useState } from "react";
import { createAutoDriveApi } from "@autonomys/auto-drive";

const api = createAutoDriveApi({
  apiKey: "<api-key>",
  apiUrl: "https://demo.auto-drive.autonomys.xyz/api",
});

export const Component = () => {
  const [file, setFile] = useState(null);

  const onUpload = async () => {
    const cid = await api.uploadFileFromInput(file, {
      password: undefined,
      compression: true,
    });

    alert(`File uploaded: ${cid}`);
  };

  return (
    <div>
      <input type="file" onChange={(e) => setFile(e.target.files[0])} />
      <button onClick={onUpload}>Upload</button>
    </div>
  );
};
