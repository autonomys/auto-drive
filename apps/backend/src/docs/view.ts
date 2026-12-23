export const docsView = `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no">
        <title>Elements in HTML</title>
      
        <script
          src="https://unpkg.com/@stoplight/elements@9.0.30/web-components.min.js"
          integrity="sha384-cUNgzzIq03hUQLuTMVBz8PsfjA7cwqO8gk+69PetkMuIIgt3N/ecXzm+ee34bsgK"
          crossorigin="anonymous"
        ></script>
        <link
          rel="stylesheet"
          href="https://unpkg.com/@stoplight/elements@9.0.30/styles.min.css"
          integrity="sha384-iVQBHadsD+eV0M5+ubRCEVXrXEBj+BqcuwjUwPoVJc0Pb1fmrhYSAhL+BFProHdV"
          crossorigin="anonymous"
        >
      </head>
      <body>

        <elements-api
          apiDescriptionUrl="${process.env.API_DESCRIPTION_URL}"
          router="hash"
        />

      </body>
    </html>
`
